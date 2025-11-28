(function (g) {
    "use strict";

    /**
     * Virtual Game Boy divider + RNG shim.
     * Tracks a 16-bit divider counter and exposes helpers that mimic the way
     * pokered samples rDIV multiple times per frame.
     */

    const CYCLES_PER_FRAME = 70224;   // ~4.19MHz / 59.7fps
    const SUBSTEP_CYCLES = 32;        // small nudge to desync successive samples
    const DIV_MASK = 0xFFFF;

    let divider = 0;
    let randomAdd = (Math.random() * 256) | 0;
    let randomSub = (Math.random() * 256) | 0;
    let lastRandomByte = 0;

    function step(cycles) {
        const inc = Number.isFinite(cycles) ? (cycles | 0) : CYCLES_PER_FRAME;
        divider = (divider + inc) & DIV_MASK;
    }

    function stepFrame() {
        step(CYCLES_PER_FRAME);
    }

    function sampleDiv() {
        return (divider >> 8) & 0xFF;
    }

    function getCounter() {
        return divider & DIV_MASK;
    }

    function nudge(cycles = SUBSTEP_CYCLES) {
        step(cycles);
    }

    function randomByte() {
        nudge();
        const divSampleA = sampleDiv();
        randomAdd = (randomAdd + divSampleA) & 0xFF;

        nudge();
        const divSampleB = sampleDiv();
        randomSub = (randomSub - divSampleB) & 0xFF;
        lastRandomByte = randomSub;
        return randomSub;
    }

    function randomRange(maxExclusive) {
        if (!Number.isFinite(maxExclusive) || maxExclusive <= 0) {
            return 0;
        }
        return Math.abs(randomByte()) % maxExclusive;
    }

    g.GBClock = {
        step,
        stepFrame,
        nudge,
        getDiv: sampleDiv,
        getCounter,
        randomByte,
        randomRange,
        getLastRandomByte: () => lastRandomByte & 0xFF,
        seedDivider(value) {
            if (Number.isFinite(value)) {
                divider = value & DIV_MASK;
            }
        },
        seedRandomState({ add, sub } = {}) {
            if (Number.isFinite(add)) randomAdd = add & 0xFF;
            if (Number.isFinite(sub)) randomSub = sub & 0xFF;
        }
    };

})(window);
