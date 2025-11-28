(function (g) {
    "use strict";

    // Cache sheet ids per "sprite path + mode" so multiple NPCs can reuse them.
    const sheetCache = new Map(); // key -> sheetId
    const npcMap = new Map();     // actorId -> npc state
    const npcByObjectId = new Map(); // normalized object id -> npc state
    const tileLocks = new Map();  // "tx,ty" -> actorId currently occupying/reserving the tile
    let mapId = null;

    // Runtime state machine labels for each NPC sprite.
    const STATUS = {
        INIT: "init",
        READY: "ready",
        DELAY: "delay",
        WALKING: "walking"
    };

    // Authored movement behaviors we currently support.
    const BEHAVIOR = {
        STAY: "stay",
        WALK: "walk",
        SCRIPT: "script"
    };

    const DIR_POOL = ["down", "up", "left", "right"];
    const SHORT_DELAY_FRAMES = 8;      // brief pause when a move fails so NPCs do not jitter
    const INITIAL_SPAWN_DELAY = 32;    // prevent immediate movement after warps/seam loads
    const MAX_DELAY_FRAMES = 256;      // longer idle window to match the slower GB sprite cadence
    const DEFAULT_VIEW_SPEC = { cols: 10, rows: 9 };

    function tileKey(tx, ty) {
        return `${tx},${ty}`;
    }

    function makeSheetKey(path, mode) {
        return `${path}|${mode}`;
    }

    function ensureSheet(path, mode) {
        const key = makeSheetKey(path, mode);
        if (sheetCache.has(key)) return sheetCache.get(key);
        const sheetId = `NPC_SHEET_${sheetCache.size}`;
        const cols = (mode === 1) ? 4 : 2;
        Sprites.defineSheet(sheetId, {
            image: path,
            cols,
            mode: mode || 0
        });
        sheetCache.set(key, sheetId);
        return sheetId;
    }

    function clear() {
        npcMap.forEach(npc => {
            if (npc.tile) {
                tileLocks.delete(tileKey(npc.tile.tx, npc.tile.ty));
                npc.tile = null;
            }
            if (npc.actorId) Sprites.despawn(npc.actorId);
        });
        npcMap.clear();
        npcByObjectId.clear();
        tileLocks.clear();
        mapId = null;
    }

    function attachMap(map) {
        clear();
        if (!map) return;
        mapId = map.id || null;
        const objects = Array.isArray(map.objects) ? map.objects : [];
        objects.forEach(obj => {
            if (!obj || obj.kind !== "npc") return;
            spawnNpc(obj);
        });
    }

    function spawnNpc(def) {
        console.debug("spawning npc...");
        const spritePath = String(def.sprite || "").trim();
        if (!spritePath) return;
        const mode = Number.isFinite(def.mode) ? def.mode : 0;
        const sheetId = ensureSheet(spritePath, mode);
        const actorId = `${mapId || "map"}_${def.id || def.name || sheetId}`;
        const px = Math.trunc(def.x || 0) * 16;
        const py = Math.trunc(def.y || 0) * 16;
        Sprites.spawn({
            id: actorId,
            sheet: sheetId,
            x: px,
            y: py,
            facing: def.facing || "down",
            voff: Number.isFinite(def.voff) ? def.voff : -4,
            controllable: false   // NPC movement comes from this manager, not player input
        });
        const rec = {
            actorId,
            objectId: def.id || null,
            def,
            state: {
                behavior: normalizeBehavior(def.movement),
                status: STATUS.DELAY,
                delayFrames: INITIAL_SPAWN_DELAY,
                route: normalizeRoute(def),
                routeIndex: 0
            },
            tile: null
        };
        npcMap.set(actorId, rec);
        if (rec.objectId) {
            npcByObjectId.set(rec.objectId, rec);
        }
        syncNpcTile(rec);
    }

    function update(dt) {
        const player = (window.Sprites && typeof Sprites.get === "function") ? Sprites.get("player") : null;
        const playerMoving = !!(player && player.moving);
        const textboxOpen = !!(window.TextBox && typeof TextBox.anyOpen === "function" && TextBox.anyOpen());
        const viewBounds = getViewBounds();

        npcMap.forEach(rec => {
            const actor = Sprites.get(rec.actorId);
            if (!actor) return;

            syncNpcTile(rec);
            const tile = rec.tile;
            if (!tile || !isTileWithinBounds(tile.tx, tile.ty, viewBounds)) {
                return;
            }

            if (textboxOpen) {
                return;
            }

            // Walking NPCs are allowed to finish their step even if the player starts moving midway.
            if (rec.state.status === STATUS.WALKING) {
                if (!actor.moving) {
                    beginDelay(rec, rollDelayFrames());
                    syncNpcTile(rec);
                }
                return;
            }

            // Delay timers tick only when the player is stationary, matching Gen 1 pacing.
            if (rec.state.status === STATUS.DELAY) {
                if (!playerMoving) {
                    rec.state.delayFrames = Math.max(0, rec.state.delayFrames - 1);
                    if (rec.state.delayFrames === 0) {
                        rec.state.status = STATUS.READY;
                    }
                }
                return;
            }

        if (rec.state.status === STATUS.INIT) {
            rec.state.status = STATUS.DELAY;
            rec.state.delayFrames = Math.max(1, INITIAL_SPAWN_DELAY);
        }

            if (rec.state.status !== STATUS.READY) {
                return;
            }

            if (playerMoving) {
                // Player is between tiles; defer NPC movement until the player settles.
                return;
            }

            if (rec.state.behavior === BEHAVIOR.WALK) {
                if (!attemptRandomWalk(rec, actor, viewBounds)) {
                    beginDelay(rec, SHORT_DELAY_FRAMES);
                }
                return;
            }

            if (rec.state.behavior === BEHAVIOR.SCRIPT) {
                if (!runScriptedStep(rec, actor, viewBounds)) {
                    beginDelay(rec, rollDelayFrames());
                }
                return;
            }

            // Default "stay" behavior simply idles with small pauses so NPCs still feel alive.
            beginDelay(rec, rollDelayFrames());
        });
    }

    function syncNpcTile(rec) {
        if (!rec || !rec.actorId || !window.Sprites || !window.Collision) return;
        const actor = Sprites.get(rec.actorId);
        if (!actor) return false;
        // When an NPC just started walking we know its destination via _nextLanding; reserve that tile immediately.
        const landing = actor._nextLanding;
        const tx = landing ? landing.tx : Collision.toTileX(actor.x);
        const ty = landing ? landing.ty : Collision.toTileY(actor.y);
        if (!Number.isFinite(tx) || !Number.isFinite(ty)) return false;

        const prev = rec.tile;
        const changed = !prev || prev.tx !== tx || prev.ty !== ty;
        if (prev && (prev.tx !== tx || prev.ty !== ty)) {
            tileLocks.delete(tileKey(prev.tx, prev.ty));
        }
        const key = tileKey(tx, ty);
        tileLocks.set(key, rec.actorId);
        rec.tile = { tx, ty };
        return changed;
    }

    function isTileBlocked(tx, ty, opts) {
        const key = tileKey(Math.trunc(tx), Math.trunc(ty));
        const occupant = tileLocks.get(key);
        if (!occupant) return false;
        const ignoreId = opts && opts.ignoreId;
        if (ignoreId && ignoreId === occupant) return false;
        return true;
    }

    function onPressA(obj, ctx) {
        if (!obj || !obj.id) return;
        const rec = npcByObjectId.get(obj.id);
        if (!rec) return;
        const actor = Sprites.get(rec.actorId);
        if (!actor) return;
        const dir = ctx && (ctx.dir || ctx.facing);
        const faceDir = oppositeDir(dir);
        if (faceDir) {
            Sprites.face(rec.actorId, faceDir);
        }
    }

    // Authoring helper: convert arbitrary movement strings to a known behavior.
    function normalizeBehavior(raw) {
        const val = String(raw || "stay").toLowerCase();
        if (val === BEHAVIOR.WALK) return BEHAVIOR.WALK;
        if (val === BEHAVIOR.SCRIPT) return BEHAVIOR.SCRIPT;
        return BEHAVIOR.STAY;
    }

    // Some NPCs may define a deterministic route; copy it when provided so we can replay it later.
    function normalizeRoute(def) {
        const src = Array.isArray(def.route)
            ? def.route
            : Array.isArray(def.path)
                ? def.path
                : Array.isArray(def.movementRoute)
                    ? def.movementRoute
                    : null;
        if (!src || src.length === 0) return null;
        return src.map(step => String(step || "").trim());
    }

    // Transition an NPC into its delay state so it waits the requested number of frames.
    function beginDelay(rec, frames) {
        rec.state.status = STATUS.DELAY;
        rec.state.delayFrames = Math.max(1, frames | 0);
    }

    // Roll a delay that mirrors the original game's 0-0x7F timing window.
    function rollDelayFrames() {
        // Match the GB logic by rolling within [0,0x7F]; treat 0 as a long pause just like the original bug.
        const raw = randByte();
        const normalized = raw & 0xFF;
        return (normalized === 0) ? MAX_DELAY_FRAMES : normalized % MAX_DELAY_FRAMES;
    }

    // Randomly choose a direction and try to start a one-tile walk, mirroring idle NPC behavior in Gen 1.
    function attemptRandomWalk(rec, actor, viewBounds) {
        if (!actor || actor.moving) return false;
        const dirs = shuffledDirections();
        for (let i = 0; i < dirs.length; i++) {
            if (startNpcMove(rec, dirs[i], actor, viewBounds)) {
                return true;
            }
        }
        return false;
    }

    // Execute the next command in a deterministic route, supporting future cutscenes/trainers.
    function runScriptedStep(rec, actor, viewBounds) {
        if (!rec.state.route || rec.state.route.length === 0) {
            return false;
        }
        if (rec.state.routeIndex >= rec.state.route.length) {
            rec.state.routeIndex = 0;
        }
        const rawCmd = rec.state.route[rec.state.routeIndex++] || "";
        const cmd = rawCmd.toLowerCase();

        if (cmd.startsWith("face")) {
            const dir = cmd.replace("face", "").trim();
            if (DIR_POOL.includes(dir)) {
                Sprites.face(rec.actorId, dir);
                beginDelay(rec, SHORT_DELAY_FRAMES);
                return true;
            }
            return false;
        }

        if (DIR_POOL.includes(cmd)) {
            return startNpcMove(rec, cmd, actor, viewBounds);
        }

        if (cmd.startsWith("wait")) {
            const amount = parseInt(cmd.replace("wait", ""), 10);
            beginDelay(rec, Number.isFinite(amount) ? amount : rollDelayFrames());
            return true;
        }

        // Unknown command – fail silently so we don't break other NPC logic.
        return false;
    }

    // Attempt to move an NPC one tile; on success mark the state so collision + AI logic know we're walking.
    function startNpcMove(rec, dir, actor, viewBounds) {
        if (!actor || actor.moving) return false;
        if (!window.Sprites || typeof Sprites.startMove !== "function") return false;

        const dest = nextTileFor(actor, dir);
        if (dest && playerOccupiesTile(dest.tx, dest.ty)) {
            return false;
        }
        if (dest && !isTileWithinBounds(dest.tx, dest.ty, viewBounds)) {
            return false;
        }

        const ok = Sprites.startMove(rec.actorId, dir);
        if (!ok) return false;
        rec.state.status = STATUS.WALKING;
        rec.state.delayFrames = 0;
        syncNpcTile(rec);
        return true;
    }

    // Helper: return a randomly shuffled copy of the base direction list.
    function shuffledDirections() {
        const list = DIR_POOL.slice();
        for (let i = list.length - 1; i > 0; i--) {
            const j = randByte() % (i + 1);
            const tmp = list[i];
            list[i] = list[j];
            list[j] = tmp;
        }
        return list;
    }

    function oppositeDir(dir) {
        switch (String(dir || "").toLowerCase()) {
            case "up": case "n": return "down";
            case "down": case "s": return "up";
            case "left": case "w": return "right";
            case "right": case "e": return "left";
            default: return null;
        }
    }

    // Resolve the current camera view in tile units so movement and random walkers can
    // respect the visible bounds when needed.
    function getViewBounds() {
        const spec = (window.Renderer && typeof Renderer.getViewSpec === "function")
            ? Renderer.getViewSpec()
            : DEFAULT_VIEW_SPEC;
        const origin = (window.Camera && typeof Camera.getOrigin === "function")
            ? Camera.getOrigin()
            : { ox: 0, oy: 0 };
        return {
            left: origin.ox,
            right: origin.ox + spec.cols,
            top: origin.oy,
            bottom: origin.oy + spec.rows
        };
    }

    function isTileWithinBounds(tx, ty, bounds) {
        if (!bounds) return true;
        if (tx == null || ty == null) return true;
        return tx >= bounds.left && tx < bounds.right && ty >= bounds.top && ty < bounds.bottom;
    }

    // Calculate the map tile an actor would occupy if they stepped one tile in dir.
    function nextTileFor(actor, dir) {
        if (!actor || !window.Collision) return null;
        const delta = dirDelta(dir);
        if (!delta) return null;
        const tx = Collision.toTileX(actor.x);
        const ty = Collision.toTileY(actor.y);
        return { tx: tx + delta.dx, ty: ty + delta.dy };
    }

    function dirDelta(dir) {
        switch (String(dir || "").toLowerCase()) {
            case "up": case "n": return { dx: 0, dy: -1 };
            case "down": case "s": return { dx: 0, dy: 1 };
            case "left": case "w": return { dx: -1, dy: 0 };
            case "right": case "e": return { dx: 1, dy: 0 };
            default: return null;
        }
    }

    // Treat the player's current tile as solid so NPCs never walk through them.
    function playerOccupiesTile(tx, ty) {
        if (!window.Sprites || !window.Collision || typeof Sprites.get !== "function") return false;
        const player = Sprites.get("player");
        if (!player) return false;
        const px = Collision.toTileX(player.x);
        const py = Collision.toTileY(player.y);
        return px === Math.trunc(tx) && py === Math.trunc(ty);
    }

    // Locate an NPC record by the tile it currently occupies.
    function recordAtTile(tx, ty) {
        const key = tileKey(Math.trunc(tx), Math.trunc(ty));
        const actorId = tileLocks.get(key);
        if (!actorId) return null;
        return npcMap.get(actorId) || null;
    }

    function objectAtTile(tx, ty) {
        const rec = recordAtTile(tx, ty);
        return rec ? rec.def : null;
    }

    function randByte() {
        if (window.GBClock && typeof GBClock.randomByte === "function") {
            return GBClock.randomByte();
        }
        return (Math.random() * 256) | 0;
    }

    function isObjectAtTile(obj, tx, ty) {
        if (!obj || obj.id == null) return false;
        const rec = npcByObjectId.get(obj.id);
        if (!rec || !rec.tile) return false;
        return rec.tile.tx === Math.trunc(tx) && rec.tile.ty === Math.trunc(ty);
    }

    g.NpcManager = {
        attachMap,
        clear,
        update,
        list() { return Array.from(npcMap.values()); },
        isTileBlocked,
        onPressA,
        objectAtTile,
        isObjectAtTile
    };

})(window);
