const jp = new Joypad({ repeatDelayFrames: 12, repeatRateFrames: 3 });

// Map directory and entry map (keep consistent with your existing load call)
const MAP_DIR = "res/bg/maps/";

// Initialize world manager with map directory
if (window.World && typeof World.init === 'function') {
    World.init({ dir: MAP_DIR });
    World.setDir && World.setDir(MAP_DIR);
}

// Simple busy gate to pause interactions during transitions/warps
let WORLD_BUSY = false;

// Track the player's last known tile for onStep triggers
let _lastPlayerTx = null, _lastPlayerTy = null;
let _lastPendingLandingKey = null;

// Track if the player was bumping against an onBump trigger
let _wasBumping = false;

// Auto-walk input lock flag: true while the player is performing an automatic one-tile step
let AUTO_WALKING = false;

// Input suppression gate after UI closes (e.g., textbox)
// Tuned to ~0.5s at 60fps; adjust to taste to better match GB feel.
const INPUT_SUPPRESS_FRAMES = 30;

// Tracks how many frames remain to ignore player inputs entirely.
// While > 0, we treat input as “locked” the same way as during warps/auto-walk.
let _inputSuppressFrames = 0;

// Tracks the previous textbox-open state for edge detection.
let _wasTextboxOpen = false;

// Grass overlay frame (when player stands in tall grass).  0x0E is the typical v-shape tall grass, 0x0F is the one used in select areas (Viridian Forest and Safari Zone off the top of my head)
const GRASS_OVERLAY_FRAMES = {
    default: 0x0E,
    // route1: 0x0F
};

// Small utility that manages tall grass overlay sprites and the player head mask.
const TallGrassFX = (() => {
    const CURRENT_ID = "__grassTileCurrent";
    const NEXT_ID = "__grassTileNext";
    let headEl = null;
    let headActive = false;

    function frameForMap() {
        // Allow maps to override the grass frame (default falls back to GRASS_OVERLAY_FRAMES).
        const map = window.World && typeof World.currentMap === "function" ? World.currentMap() : null;
        if (map) {
            if (typeof map.grassOverlayFrame === "number") return map.grassOverlayFrame;
            if (Object.prototype.hasOwnProperty.call(GRASS_OVERLAY_FRAMES, map.id)) return GRASS_OVERLAY_FRAMES[map.id];
        }
        return GRASS_OVERLAY_FRAMES.default;
    }

    function showTile(kind, tx, ty) {
        if (!window.Renderer || typeof Renderer.addSprite !== "function") return;
        const id = kind === "next" ? NEXT_ID : CURRENT_ID;
        const el = Renderer.addSprite(id, frameForMap(), tx * 16, ty * 16);
        const base = parseInt(el.style.zIndex, 10) || 0;
        el.style.zIndex = String(base + 20);
    }

    function hideTile(kind) {
        if (!window.Renderer || typeof Renderer.removeSprite !== "function") return;
        const id = kind === "next" ? NEXT_ID : CURRENT_ID;
        Renderer.removeSprite(id);
    }

    function ensureHeadEl() {
        if (headEl) return headEl;
        const layer = document.getElementById("layer-sprites");
        if (!layer) return null;
        // Head overlay mirrors the player's sprite but only renders the top half.
        headEl = document.createElement("div");
        headEl.className = "sprite tall-grass-mask";
        headEl.style.width = "16px";
        headEl.style.height = "8px";
        headEl.style.position = "absolute";
        headEl.style.pointerEvents = "none";
        headEl.style.transformOrigin = "left top";
        headEl.style.overflow = "hidden";
        headEl.style.display = "none";
        layer.appendChild(headEl);
        return headEl;
    }

    function setHeadActive(flag) {
        const el = ensureHeadEl();
        if (!el) return;
        headActive = !!flag;
        el.style.display = headActive ? "block" : "none";
    }

    function reset() {
        if (window.Renderer && typeof Renderer.removeSprite === "function") {
            Renderer.removeSprite(CURRENT_ID);
            Renderer.removeSprite(NEXT_ID);
        }
        if (headEl) headEl.style.display = "none";
        headActive = false;
    }

    function updateTiles(currentTile, nextTile) {
        const currentGrass = !!(currentTile && isTallGrassTile(currentTile.tx, currentTile.ty));
        const nextGrass = !!(nextTile && isTallGrassTile(nextTile.tx, nextTile.ty));

        if (currentGrass && currentTile) {
            showTile("current", currentTile.tx, currentTile.ty);
        } else {
            hideTile("current");
        }

        if (nextGrass && nextTile) {
            showTile("next", nextTile.tx, nextTile.ty);
        } else {
            hideTile("next");
        }

        setHeadActive(currentGrass);
    }

    function onMoveStart(from, to) {
        updateTiles(from || null, to || null);
    }

    function onTileSettled(tile) {
        updateTiles(tile || null, null);
    }

    function syncHeadOverlay() {
        if (!headActive || !headEl) return;
        const player = window.Sprites && typeof Sprites.get === "function" ? Sprites.get("player") : null;
        if (!player || !player.el) return;
        headEl.style.transform = player.el.style.transform;
        headEl.style.backgroundImage = player.el.style.backgroundImage;
        headEl.style.backgroundPosition = player.el.style.backgroundPosition;
        headEl.style.backgroundSize = player.el.style.backgroundSize;
        headEl.style.width = `${player.def.frameW}px`;
        headEl.style.height = "8px";
        const base = parseInt(player.el.style.zIndex, 10) || 0;
        headEl.style.zIndex = String(base + 50);
    }

    return { reset, onMoveStart, onTileSettled, updateTiles, syncHeadOverlay };
})();

window.TallGrassFX = TallGrassFX;

function isTallGrassTile(tx, ty) {
    if (tx == null || ty == null) return false;
    if (!window.World || typeof World.worldSquareAt !== "function") return false;
    const sq = World.worldSquareAt(tx, ty);
    if (!sq) return false;
    const tags = Array.isArray(sq.tags) ? sq.tags : [];
    const surface = sq.surface || (sq.collision && sq.collision.surface) || "";
    const tagMatch = tags.some(tag => typeof tag === "string" && tag.includes("tallGrass"));
    const surfMatch = typeof surface === "string" && surface.includes("tallGrass");
    return tagMatch || surfMatch;
}

// Helper to read current player tile (safe if player not yet spawned)
function getPlayerTile() {
    const p = Sprites.get('player');
    if (!p || !window.Collision) return null;
    const tx = Collision.toTileX(p.x);
    const ty = Collision.toTileY(p.y);
    return { tx, ty };
}

// Run a list of actions returned from ObjectManager (currently: warp, script, sfx)
// Returns a Promise that resolves when the first action completes.
function runActions(actions) {
    if (!actions || actions.length === 0) return Promise.resolve();

    const act = actions[0]; // For now: first action wins (expand as needed)
    if (act.type === 'warp') {
        return runWarp(act);
    } else if (act.type === 'script') {
        // Defer to your Script runner if/when hooked up
        if (window.Script && typeof Script.run === 'function') {
            return new Promise((res) => {
                Script.run(act.id, act.args || [], {}, res);
            });
        }
        return Promise.resolve();
    } else if (act.type === 'sfx') {
        if (window.Audio && typeof Audio.playSfx === 'function') {
            Audio.playSfx(act.id);
        }
        return Promise.resolve();
    }
    return Promise.resolve();
}

// Handle warp actions: fade out, load target map, reposition player, fade in
async function runWarp(act) {
    if (WORLD_BUSY) return; // avoid re-entrancy
    WORLD_BUSY = true;

    try {
        // Optional SFX on warp activation
        if (act.sfx && window.Audio && typeof Audio.playSfx === 'function') {
            Audio.playSfx(act.sfx);
        }

        // Fade out (default to Gen1 style if unspecified)
        const outFx = (act.transition && act.transition.out) || 'gen1ToBlack';
        if (window.Transitions && typeof Transitions[outFx] === 'function') {
            await Transitions[outFx]({ duration: 320 });
        }
        // Clear current BG while black
        if (window.Renderer && typeof Renderer.clearBg === 'function') {
            Renderer.clearBg();
        }
        TallGrassFX.reset();

        // Load and attach the destination map
        const mapId = String(act.to.mapId || '');
        if (!mapId) throw new Error('Warp has empty to.mapId');

        const res = await MapLoader.loadMap(MAP_DIR, mapId);
        const nextMap = res && res.map;
        if (!nextMap) throw new Error('Failed to load destination map: ' + mapId);

        // Attach world first (preload neighbors, manage BGM)
        if (window.World && typeof World.attachMap === 'function') {
            await World.attachMap(nextMap);
        }

        // Attach map to renderer/collision/objects
        Renderer.attachMap(nextMap);
        Collision.attachMap(nextMap);
        if (window.ObjectManager) ObjectManager.attachMap(nextMap);
        if (window.NpcManager && typeof NpcManager.attachMap === "function") {
            NpcManager.attachMap(nextMap);
        }

        // Move player to destination tile (snap to 16px grid) and apply facing if provided
        const p = Sprites.get('player');
        if (p) {
            const destX = Number.isFinite(act.to.x) ? (Math.trunc(act.to.x) * 16) : p.x;
            const destY = Number.isFinite(act.to.y) ? (Math.trunc(act.to.y) * 16) : p.y;
            p.x = destX; p.y = destY;

            // Optional: arrival facing from warp definition
            if (act.to && act.to.facing != null) {
                p.facing = String(act.to.facing);
            }

            // Reset player state so we don't chain movement across warp
            p.moving = false;
            p.animTick = 0;

        // Reset last-tile tracker so onStep for the new tile can fire once post-warp
        const curTile = getPlayerTile();
        if (curTile) { _lastPlayerTx = curTile.tx; _lastPlayerTy = curTile.ty; }
        TallGrassFX.onTileSettled(curTile || null);

            // Force camera to re-evaluate view next frame
            Camera.setTarget(p);

            const TILE = 16;
            const ox = Math.floor((p.x - Camera.cx) / TILE);
            const oy = Math.floor((p.y - Camera.cy) / TILE);
            Renderer.drawView(ox, oy);
        }

        // Fade back in (default to Gen1 style if unspecified)
        const inFx = (act.transition && act.transition.in) || 'gen1FromBlack';
        if (window.Transitions && typeof Transitions[inFx] === 'function') {
            await Transitions[inFx]({ duration: 320 });
        }

        // Auto-walk one tile in current facing if requested by the warp
        if (act.autoWalk) {
            // Engage lock immediately so the very next frame sees jp=null for the player
            AUTO_WALKING = true;

            // Defer the actual move start by one tick so WORLD_BUSY is cleared
            setTimeout(() => {
                const p = Sprites.get('player');
                if (p && window.Collision && typeof Sprites.startMove === 'function') {
                    const tx = Collision.toTileX(p.x);
                    const ty = Collision.toTileY(p.y);
                    const res = Collision.canStartStep(tx, ty, p.facing, { moveMode: p.moveMode || 'WALK', actorId: 'player' });

                    if (res && res.ok && res.mode === "WALK") {
                        Sprites.startMove('player', p.facing);
                    } else {
                        // Nothing to do (blocked) — ensure we don't remain locked
                        AUTO_WALKING = false;
                    }
                } else {
                    AUTO_WALKING = false;
                }
            }, 0);
        }

        // Post-warp flags: mark once-used and setOnUse flags if any
        if (window.Flags) {
            // "once": set a conventional used flag to suppress future triggers
            if (act.once && act.object && act.object.id != null) {
                const usedKey = "obj:" + String(nextMap.id || '') + ":" + String(act.object.id) + ":used";
                Flags.set(usedKey, true);
            }
            // User-authored flags to set after success
            if (Array.isArray(act.setOnUse)) {
                for (let i = 0; i < act.setOnUse.length; i++) {
                    Flags.set(String(act.setOnUse[i]), true);
                }
            }
        }
    } catch (e) {
        console.error(e);
    } finally {
        WORLD_BUSY = false;
    }
}

window.DebugWarpTo = function(opts) {
    if (!opts) return;
    const mapId = opts.mapId || opts.id;
    if (!mapId) {
        console.warn("DebugWarpTo: missing mapId");
        return;
    }
    const action = {
        type: "warp",
        to: {
            mapId: String(mapId),
            x: Number.isFinite(opts.x) ? Math.trunc(opts.x) : undefined,
            y: Number.isFinite(opts.y) ? Math.trunc(opts.y) : undefined,
            facing: opts.facing || undefined
        },
        transition: {
            out: (opts.transition && opts.transition.out) || "gen1ToBlack",
            in: (opts.transition && opts.transition.in) || "gen1FromBlack"
        },
        autoWalk: false
    };
    runWarp(action);
};

// Testing map loading system
MapLoader.loadMap("res/bg/maps/", "playerRoom").then(({ map }) => {
    if (!map) return;
    Renderer.init();
    Renderer.attachMap(map);
    Collision.attachMap(map);

    // Attach world (tracks current map and preloads neighbors)
    if (window.World && typeof World.attachMap === 'function') {
        World.attachMap(map);
    }

    // Attach objects so triggers can be queried
    if (window.ObjectManager) ObjectManager.attachMap(map);

    Renderer.drawView(0, 0);
    TallGrassFX.reset();

    // spawn player
    const p = Sprites.spawn({
        id: 'player',
        sheet: 'PLAYER_MODE0',
        x: 48, y: 96,  // in px, so specify (tile x 16) i.3. (3, 6) = (48, 96)
        facing: 'down'
    });
    Camera.setTarget(p);

    // Initialize last known tile for onStep detection
    const cur = getPlayerTile();
    if (cur) { _lastPlayerTx = cur.tx; _lastPlayerTy = cur.ty; }
    TallGrassFX.onTileSettled(cur || null);

    Debug.init();
});

// Initialize renderer & scene system
// Renderer.init();
const scenes = new SceneManager();

// const box = new TextBox();
// box.show(`This is magic!*PAUSE,TEST:\n *DOTS,3:Press A to continue.`);

// Sprites test mode 0
Sprites.defineSheet(`PLAYER_MODE0`, {
    image: `res/spr/overworld/player.png`,
    cols: 2,
    mode: 0
});
// Sprites test mode 1
// Sprites.defineSheet(`PLAYER_MODE1`, {
//     image: `res/spr/overworld/player1.png`,
//     cols: 4,
//     mode: 1
// });

// box.show(`This is a test*DOTS,3:\n ...To see if the DOTS function works!`, {speed: "MED"});
// Demo scenes you can delete later
// function TitleScene(){
//     const box = new TextBox();
//     this.onEnter = function(){ box.show("Hello! Press START to begin.  Either dismiss the textbox or press START now.", { pt: true }); };
//     this.update  = function(dt){
//         box.update();
//         if (jp.pressed('start')) scenes.replace(new OverworldScene());
//         if (jp.pressed('a')) box.advance();
//     };
//     this.draw    = function(){ /* DOM is already updated by components */ };
//     this.onExit  = function(){ box.hide(); };
// }
//
// function OverworldScene(){
//     // super-minimal: fill tiles with a single metatile index
//     const grass = Array(90).fill(5);
//     const pid = 'player';
//     let px = 64, py = 64, frame = 0, t = 0;
//
//     this.onEnter = function(){
//         Renderer.drawTiles(grass);
//         Renderer.addSprite(pid, frame, px, py);
//     };
//     this.update = function(dt){
//         t += dt;
//         // input: one step per repeat for grid movement
//         const step = 16;
//         if (jp.pressed('up')    || jp.repeat('up'))    py = Math.max(0, py - step);
//         else if (jp.pressed('down')  || jp.repeat('down'))  py = Math.min(128, py + step);
//         else if (jp.pressed('left')  || jp.repeat('left'))  px = Math.max(0, px - step);
//         else if (jp.pressed('right') || jp.repeat('right')) px = Math.min(144, px + step);
//         frame = (frame + 1) % 4;
//         Renderer.updateSprite(pid, frame, px, py);
//         if (jp.pressed('start')) scenes.replace(new TitleScene());
//     };
//     this.draw = function(){};
//     this.onExit = function(){ Renderer.removeSprite(pid); };
// }
//
// scenes.replace(new TitleScene());

// simple fixed-step loop without modules
let acc = 0, last = performance.now();
const STEP = 1000/60;
const MAX_FRAME = 250;
const MAX_STEPS = 5;

function update(dt){
    if (window.GBClock && typeof GBClock.stepFrame === "function") {
        GBClock.stepFrame();
    }
    FocusManager.update({ jp, dt});
    FocusManager.handleInput({ jp, dt});

    scenes.update(dt);

    // Track textbox close to start an input suppression window.
    // This prevents a held A (or any key) that closed the textbox from immediately
    // re-triggering interactions on the same frame tick.
    const nowTextboxOpen = TextBox.anyOpen();
    if (_wasTextboxOpen && !nowTextboxOpen) {
        // Textbox just closed this frame → engage suppression window
        _inputSuppressFrames = INPUT_SUPPRESS_FRAMES;
    }
    _wasTextboxOpen = nowTextboxOpen;

    // Count down suppression window (if any)
    if (_inputSuppressFrames > 0) {
        _inputSuppressFrames--;
    }

    // Convenience flag for this frame
    const INPUT_SUPPRESSED = (_inputSuppressFrames > 0);
    
    // Lock player input while textbox is open, world is busy, auto-walking,
    // or during the post-textbox input suppression window.
    const lockInput = nowTextboxOpen || WORLD_BUSY || AUTO_WALKING || INPUT_SUPPRESSED;

    Sprites.update({ jp, dt, inputLock: lockInput });
    if (window.NpcManager && typeof NpcManager.update === "function") {
        NpcManager.update(dt);
    }
    const playerRef = Sprites.get('player');
    // Update grass overlays every frame based on the square we occupy and the pending landing tile.
    if (playerRef && window.Collision) {
        const tx = Collision.toTileX(playerRef.x);
        const ty = Collision.toTileY(playerRef.y);
        const nextTile = playerRef.moving ? (playerRef._nextLanding || null) : null;
        TallGrassFX.updateTiles({ tx, ty }, nextTile);
    } else {
        TallGrassFX.updateTiles(null, null);
    }
    // When the player step just finished, apply seam switch immediately
    if (playerRef && window.World && typeof World.checkMapSwitchAndApply === 'function') {
        const atBoundary = (playerRef.x % 16 === 0) && (playerRef.y % 16 === 0);
        if (atBoundary) {
            World.checkMapSwitchAndApply(playerRef);
        }
    }
    Camera.update();

    // Object triggers: STEP
    // if (!WORLD_BUSY && window.ObjectManager && window.Collision) {
    //     const p = Sprites.get('player');
    //     if (p && !p.moving) {
    //         const cur = getPlayerTile();
    //         if (cur) {
    //             // Fire onStep only when tile truly changed since last settled position
    //             if (cur.tx !== _lastPlayerTx || cur.ty !== _lastPlayerTy) {
    //                 _lastPlayerTx = cur.tx; _lastPlayerTy = cur.ty;
    //                 const actions = ObjectManager.onStep({ tx: cur.tx, ty: cur.ty });
    //                 if (actions && actions.length > 0) {
    //                     // Run first action (warp/script/sfx)
    //                     runActions(actions);
    //                 }
    //             }
    //         }
    //     }
    // }
    if (!WORLD_BUSY && window.Collision) {
        const p = playerRef;
        if (p && !p.moving) {
            const cur = getPlayerTile();
            if (cur) {
                // Fire onStep only when tile truly changed since last settled position
                if (cur.tx !== _lastPlayerTx || cur.ty !== _lastPlayerTy) {
                    _lastPlayerTx = cur.tx; _lastPlayerTy = cur.ty;
                    TallGrassFX.onTileSettled(cur);

                    // New code: seamless map switch if the settled tile belongs to a neighbor
                    if (window.World && typeof World.checkMapSwitchAndApply === 'function') {
                        World.checkMapSwitchAndApply(p);
                    }

                    // New code: world-aware onStep with precedence (owning map > OOB current)
                    const actions = (window.World && typeof World.onStep === 'function')
                        ? World.onStep({ tx: cur.tx, ty: cur.ty })
                        : (window.ObjectManager ? ObjectManager.onStep({ tx: cur.tx, ty: cur.ty }) : []);

                    if (actions && actions.length > 0) {
                        runActions(actions);
                    }
                }
            }
        } else if (!p) {
            TallGrassFX.onTileSettled(null);
        }
    }

    // If we are in auto-walk mode, unlock input once the player finishes the one-tile move
    if (AUTO_WALKING) {
        const p = playerRef;
        if (p && !p.moving) {
            AUTO_WALKING = false;
        }
    }

    // Do not accept A-press interactions during suppression;
    // this avoids instant re-trigger after closing a textbox.
    if (!WORLD_BUSY && !AUTO_WALKING && !nowTextboxOpen && !INPUT_SUPPRESSED && window.ObjectManager) {
        const wantA = jp.pressed('a');
        if (wantA) {
            const p = playerRef;
            if (p) {
                const cur = getPlayerTile();
                if (cur) {
                    // const actions = ObjectManager.onPressA({ tx: cur.tx, ty: cur.ty, dir: p.facing });
                    // World-aware onPressA
                    const actions = (window.World && typeof World.onPressA === 'function')
                        ? World.onPressA({ tx: cur.tx, ty: cur.ty, dir: p.facing })
                        : (window.ObjectManager ? ObjectManager.onPressA({ tx: cur.tx, ty: cur.ty, dir: p.facing }) : []);
                    if (actions && actions.length > 0) {
                        runActions(actions);
                    }
                }
            }
        }
    }

    // Ignore bump triggers during suppression to keep behavior consistent
    if (!WORLD_BUSY && !AUTO_WALKING && !INPUT_SUPPRESSED && window.ObjectManager) {
        const p = playerRef;
        if (p) {
            const justBumped = !!p.bumping && !_wasBumping;
            _wasBumping = !!p.bumping;

            if (justBumped) {
                const cur = getPlayerTile();
                if (cur) {
                    // const actions = ObjectManager.onBump({ tx: cur.tx, ty: cur.ty, dir: p.facing });
                    // World-aware onBump
                    const actions = (window.World && typeof World.onBump === 'function')
                        ? World.onBump({ tx: cur.tx, ty: cur.ty, dir: p.facing })
                        : (window.ObjectManager ? ObjectManager.onBump({ tx: cur.tx, ty: cur.ty, dir: p.facing }) : []);
                    if (actions && actions.length > 0) {
                        runActions(actions);
                    }
                }
            }
            if (p._clipBump) {
                // When walk-through-walls is enabled, we manually trigger bump actions for the ignored tile.
                const ctx = p._clipBump;
                p._clipBump = null;
                const actions = (window.World && typeof World.onBump === 'function')
                    ? World.onBump({ tx: ctx.tx, ty: ctx.ty, dir: ctx.dir })
                    : (window.ObjectManager ? ObjectManager.onBump({ tx: ctx.tx, ty: ctx.ty, dir: ctx.dir }) : []);
                if (actions && actions.length > 0) {
                    runActions(actions);
                }
            }
        } else {
            _wasBumping = false;
        }
    }

    const landingKey = (playerRef && playerRef._nextLanding)
        ? `${playerRef._nextLanding.tx},${playerRef._nextLanding.ty}`
        : null;
    if (landingKey && landingKey !== _lastPendingLandingKey) {
        if (window.GBClock && typeof GBClock.randomByte === "function") {
            GBClock.randomByte();
        }
        _lastPendingLandingKey = landingKey;
    } else if (!landingKey) {
        _lastPendingLandingKey = null;
    }

    TallGrassFX.syncHeadOverlay();
    Debug.update();
    Renderer.animate();
}

function draw() {
    // dom updates if separate renderer
    scenes.draw();
}

function frame(now){
    let delta = now - last; last = now;

    // clamp huge pauses to keep loop stable
    if (delta > MAX_FRAME) delta = MAX_FRAME;

    acc += delta;

    // catch up
    let steps = 0;
    while (acc >= STEP && steps < MAX_STEPS) { jp.poll(); update(STEP/1000); acc -= STEP; steps++; }

    draw();
    requestAnimationFrame(frame);
}

// safety: clear input when window loses focus so keys don't get “stuck”
addEventListener('blur', () => { acc = 0; last = performance.now(); });

requestAnimationFrame(frame);
