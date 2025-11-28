// camera system
(function(g){
    const TILE = 16;
    const GUTTER = 1;

    const Camera = {
        target: null,
        // "center" is 64x64 px in from the top and left - player is actually centered vertically, but is on the left side of the center line horizontally.
        cx: 64, cy: 64,
        setTarget(actor){ this.target = actor; },
        // Allow other systems (e.g., NPC gating) to read the top-left tile of the current view.
        getOrigin(){
            return {
                ox: Number.isFinite(this._ox) ? this._ox : 0,
                oy: Number.isFinite(this._oy) ? this._oy : 0
            };
        },
        // Centered origin (tile indices referencing the midpoint of the tile)
        getCenter(){
            return {
                cx: Number.isFinite(this._cx) ? this._cx : 0,
                cy: Number.isFinite(this._cy) ? this._cy : 0
            };
        },
        update(){
            if(!this.target) return;

            const tx = this.target.x;
            const ty = this.target.y;  // const ty = this.target.y + (this.target.voff ?? -4);

            viewLeft = tx - this.cx;
            viewTop  = ty - this.cy;

            const ox = Math.floor(viewLeft / TILE);
            const oy = Math.floor(viewTop  / TILE);
            const cx = Math.floor((viewLeft + TILE / 2) / TILE);
            const cy = Math.floor((viewTop  + TILE / 2) / TILE);
            
            if (ox !== this._ox || oy !== this._oy) {
                this._ox = ox; this._oy = oy;
                Renderer.drawView(ox, oy);
            }
            this._cx = cx;
            this._cy = cy;

            // const camX = Math.round(this.cx - tx);
            // const camY = Math.round(this.cy - ty);
            // document.documentElement.style.setProperty('--camX', camX + 'px');
            // document.documentElement.style.setProperty('--camY', camY + 'px');
            const wrap = (n) => ((n % TILE) + TILE) % TILE;
            const subX = -wrap(viewLeft) - GUTTER * TILE;
            const subY = -wrap(viewTop)  - GUTTER * TILE;
            document.documentElement.style.setProperty('--camX', subX + 'px');
            document.documentElement.style.setProperty('--camY', subY + 'px');

            // Camera offset for sprites
            document.documentElement.style.setProperty('--sprX', (-viewLeft) + 'px');
            document.documentElement.style.setProperty('--sprY', (-viewTop)  + 'px');

        }
    };
    g.Camera = Camera;
})(window);
