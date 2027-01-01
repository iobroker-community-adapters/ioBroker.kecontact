'use strict';

/*
 * Regression test for GitHub issue #628
 * https://github.com/iobroker-community-adapters/ioBroker.kecontact/issues/628
 *
 * When PV (solar surplus) automatics is toggled ON mid charging-session while there is no
 * surplus, the adapter used to enter an endless interrupted -> ready -> charging loop.
 *
 * Root cause: statistics.chargeTimestamp was set when charging first began (before PV
 * automatics was on). isContinueDueToMinChargingTime() measured against that STALE timestamp
 * and kept forcing curr = getMinCurrent(), so the "not enough power -> stopCharging()" branch
 * was never reached.
 *
 * Fix (option A): when PV automatics genuinely transitions off -> on during an active charging
 * session, re-anchor the minimum-charge-time timer by clearing statistics.chargeTimestamp. That
 * makes isContinueDueToMinChargingTime() return false on the next cycle, so stopCharging() runs.
 *
 * These tests exercise the handler for the PV automatics state and isContinueDueToMinChargingTime(),
 * and a full checkWallboxPower() regulation cycle driven right after the toggle. They are written so
 * that the decisive cases FAIL against the un-fixed main.js and PASS with the fix in place.
 *
 * Note on the fix: clearing chargeTimestamp in the handler is not sufficient on its own, because the
 * very next checkWallboxPower() cycle (triggered by forceUpdateOfCalculation()) re-anchors it to
 * 'now' via its top-of-function guard when chargingToBeStarted === true (the state a PV-off
 * max-power session leaves behind). The handler therefore also clears chargingToBeStarted, so the
 * re-anchor guard does not fire on that immediately following cycle and the negative-surplus path
 * reaches stopCharging(). The full-cycle test below asserts that end-to-end behaviour.
 */

const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();
const { describe, it } = require('mocha');

// Minimal stub for the ioBroker Adapter base class so main.js can be required and the
// Kecontact class instantiated without the full ioBroker runtime.
class AdapterStub {
    constructor() {
        // nothing - the test configures the instance explicitly
    }

    // The Kecontact constructor registers lifecycle listeners via this.on(...).
    on() {
        // no-op: the test invokes handlers (e.g. onStateChange) directly.
    }

    setState() {
        // overridden per-instance in createAdapter()
    }
}

const adapterCoreStub = {
    Adapter: AdapterStub,
    I18n: {
        translate: (...args) => args.join(' '),
    },
    '@global': true,
};

const dnsPromisesStub = {
    lookup: async host => [{ address: host, family: 4 }],
};

const Kecontact = proxyquire('./main.js', {
    '@iobroker/adapter-core': adapterCoreStub,
    'node:dns/promises': dnsPromisesStub,
});

/**
 * Build a Kecontact instance wired up for unit testing of the regulation/anchoring logic.
 *
 * @returns {object} the configured adapter instance
 */
function createAdapter() {
    const adapter = Kecontact({});

    adapter.namespace = 'kecontact.0';
    adapter.currentStateValues = {};

    const noop = () => {};
    adapter.log = { silly: noop, info: noop, debug: noop, warn: noop, error: noop };

    // setState writes through to the internal state cache (ack path) so that
    // getStateAsDate()/getStateInternal() observe the change, mirroring the real adapter.
    adapter.setState = (id, obj) => {
        adapter.setStateInternal(id, obj.val);
    };

    // Avoid side effects that need the full runtime; the fix only cares about the timestamp.
    adapter.displayChargeMode = noop;
    adapter.forceUpdateOfCalculation = noop;

    return adapter;
}

describe('wallbox host resolution', () => {
    it('resolves a hostname to all IPv4 addresses', async () => {
        const originalLookup = dnsPromisesStub.lookup;
        const lookupOptions = [];
        dnsPromisesStub.lookup = async (host, options) => {
            lookupOptions.push({ host, options });
            return [
                { address: '192.168.1.10', family: 4 },
                { address: '192.168.1.11', family: 4 },
            ];
        };

        try {
            const adapter = createAdapter();
            const addresses = await adapter.resolveHostAddresses('wallbox.local');

            expect(addresses).to.deep.equal(new Set(['192.168.1.10', '192.168.1.11']));
            expect(lookupOptions).to.deep.equal([
                { host: 'wallbox.local', options: { all: true, family: 4 } },
            ]);
        } finally {
            dnsPromisesStub.lookup = originalLookup;
        }
    });

    it('rejects hosts that do not resolve to an IPv4 address', async () => {
        const originalLookup = dnsPromisesStub.lookup;
        dnsPromisesStub.lookup = async () => [];

        try {
            const adapter = createAdapter();
            let error;
            try {
                await adapter.resolveHostAddresses('unknown-wallbox.local');
            } catch (err) {
                error = err;
            }

            expect(error).to.be.instanceOf(Error);
            expect(error.message).to.include('No IPv4 addresses found');
        } finally {
            dnsPromisesStub.lookup = originalLookup;
        }
    });

    it('propagates DNS lookup errors for invalid numeric address spellings', async () => {
        const originalLookup = dnsPromisesStub.lookup;
        const lookupError = Object.assign(new Error('getaddrinfo ENOTFOUND 0.0.0.00'), { code: 'ENOTFOUND' });
        dnsPromisesStub.lookup = async () => {
            throw lookupError;
        };

        try {
            const adapter = createAdapter();
            let error;
            try {
                await adapter.resolveHostAddresses('0.0.0.00');
            } catch (err) {
                error = err;
            }

            expect(error).to.equal(lookupError);
        } finally {
            dnsPromisesStub.lookup = originalLookup;
        }
    });

    it('matches incoming messages against the resolved addresses', () => {
        const adapter = createAdapter();
        adapter.config = { host: 'wallbox.local' };
        adapter.hostAddresses = new Set(['192.168.1.10', '192.168.1.11']);

        expect(adapter.isMessageFromWallboxOfThisInstance({ address: '192.168.1.11' })).to.equal(true);
        expect(adapter.isMessageFromWallboxOfThisInstance({ address: '192.168.1.12' })).to.equal(false);
    });

    it('rejects a resolved loopback address in the configuration check', () => {
        const adapter = createAdapter();
        adapter.config = { host: 'localhost' };
        adapter.hostAddresses = new Set(['127.0.0.1']);

        expect(adapter.checkConfig()).to.equal(false);
    });

    it('allows a hostname that resolves to a usable wallbox address', () => {
        const adapter = createAdapter();
        adapter.config = { host: 'wallbox.local' };
        adapter.hostAddresses = new Set(['192.168.1.10']);

        expect(adapter.checkConfig()).to.equal(true);
    });

    it('broadcasts forwarded messages to all adapter instances through the messagebox', () => {
        const adapter = createAdapter();
        adapter.name = 'kecontact';
        const sentMessages = [];
        adapter.sendTo = (...args) => sentMessages.push(args);

        adapter.sendMessageToOtherInstances(Buffer.from(' test '), { address: '192.168.1.20' });

        expect(sentMessages).to.deep.equal([
            [
                'kecontact',
                'wallboxMessage',
                { sourceAddress: '192.168.1.20', message: 'test' },
            ],
        ]);
    });

    it('handles a broadcast message only when its source matches this instance', () => {
        const adapter = createAdapter();
        adapter.hostAddresses = new Set(['192.168.1.10']);
        const handledMessages = [];
        adapter.handleMessage = (...args) => handledMessages.push(args);

        adapter.onMessage({
            command: 'wallboxMessage',
            message: { sourceAddress: '192.168.1.10', message: 'report 1' },
        });
        adapter.onMessage({
            command: 'wallboxMessage',
            message: { sourceAddress: '192.168.1.20', message: 'report 1' },
        });

        expect(handledMessages).to.deep.equal([['report 1', 'instance']]);
    });

    it('ignores malformed messagebox payloads', () => {
        const adapter = createAdapter();
        const handledMessages = [];
        adapter.handleMessage = (...args) => handledMessages.push(args);

        adapter.onMessage({
            command: 'wallboxMessage',
            message: { sourceAddress: '192.168.1.10', message: Buffer.from('report 1') },
        });

        expect(handledMessages).to.deep.equal([]);
    });
});

/**
 * Simulate an ioBroker state change for the PV automatics datapoint.
 *
 * @param {object} adapter the Kecontact instance
 * @param {boolean|number} newVal the new value of statePvAutomatic
 */
function firePvAutomaticChange(adapter, newVal) {
    const id = `${adapter.namespace}.${adapter.statePvAutomatic}`;
    adapter.onStateChange(id, { val: newVal, ack: false });
}

describe('stopCharging', () => {
    it('disables the wallbox when charging is active', () => {
        const adapter = createAdapter();
        adapter.setStateInternal(adapter.stateWallboxEnabled, true);
        adapter.setStateInternal(adapter.stateWallboxCurrent, 6000);

        const datagrams = [];
        adapter.sendUdpDatagram = (...args) => datagrams.push(args);
        const regulateCalls = [];
        adapter.regulateWallbox = value => regulateCalls.push(value);
        let resetCalls = 0;
        adapter.resetChargingSessionData = () => resetCalls++;

        adapter.stopCharging();

        expect(datagrams).to.deep.equal([['ena 0', true]]);
        expect(regulateCalls).to.deep.equal([]);
        expect(resetCalls).to.equal(0);
        expect(adapter.disabledByAdapter).to.equal(true);
    });

    it('regulates to zero and resets session data when no current is flowing', () => {
        const adapter = createAdapter();
        adapter.setStateInternal(adapter.stateWallboxEnabled, true);
        adapter.setStateInternal(adapter.stateWallboxCurrent, 0);

        const datagrams = [];
        adapter.sendUdpDatagram = (...args) => datagrams.push(args);
        const regulateCalls = [];
        adapter.regulateWallbox = value => regulateCalls.push(value);
        let resetCalls = 0;
        adapter.resetChargingSessionData = () => resetCalls++;

        adapter.stopCharging();

        expect(datagrams).to.deep.equal([]);
        expect(regulateCalls).to.deep.equal([0]);
        expect(resetCalls).to.equal(1);
    });

    it('does nothing when the wallbox is disabled', () => {
        const adapter = createAdapter();
        adapter.setStateInternal(adapter.stateWallboxEnabled, false);
        adapter.setStateInternal(adapter.stateWallboxCurrent, 6000);

        const datagrams = [];
        adapter.sendUdpDatagram = (...args) => datagrams.push(args);
        const regulateCalls = [];
        adapter.regulateWallbox = value => regulateCalls.push(value);
        let resetCalls = 0;
        adapter.resetChargingSessionData = () => resetCalls++;

        adapter.stopCharging();

        expect(datagrams).to.deep.equal([]);
        expect(regulateCalls).to.deep.equal([]);
        expect(resetCalls).to.equal(0);
    });

    describe('issue #662 - wallbox is still charging although it is disabled', () => {
        function createStillChargingAdapter() {
            const adapter = createAdapter();
            adapter.setStateInternal(adapter.stateWallboxEnabled, false);
            adapter.setStateInternal(adapter.stateWallboxState, 3);
            adapter.setStateInternal(adapter.stateWallboxCurrent, 6000);

            const datagrams = [];
            adapter.sendUdpDatagram = (...args) => datagrams.push(args);
            const warnings = [];
            adapter.log.warn = message => warnings.push(message);
            return { adapter, datagrams, warnings };
        }

        // Simulate that the retry interval has elapsed since first detection or last attempt.
        function stopAfterInterval(adapter) {
            adapter.stopRetryTimestamp = Date.now() - adapter.stopRetryInterval;
            adapter.stopCharging();
        }

        function fireStateChange(adapter, id, val) {
            adapter.onStateChange(`${adapter.namespace}.${id}`, { val, ack: true });
        }

        it('sends nothing on first detection', () => {
            const { adapter, datagrams, warnings } = createStillChargingAdapter();

            adapter.stopCharging();

            expect(datagrams).to.deep.equal([]);
            expect(warnings).to.deep.equal([]);
            expect(adapter.stopRetryTimestamp).to.be.greaterThan(0);
        });

        it('repeats the stop once per interval', () => {
            const { adapter, datagrams, warnings } = createStillChargingAdapter();

            adapter.stopCharging();
            adapter.stopRetryTimestamp = Date.now() - adapter.stopRetryInterval / 2;
            adapter.stopCharging();
            expect(datagrams).to.deep.equal([]);

            stopAfterInterval(adapter);
            expect(datagrams).to.deep.equal([['ena 0', true]]);
            expect(warnings).to.have.length(1);
            expect(adapter.disabledByAdapter).to.equal(true);

            adapter.stopCharging();
            expect(datagrams).to.have.length(1);

            stopAfterInterval(adapter);
            expect(datagrams).to.have.length(2);
        });

        it('gives up after five attempts and warns about it only once', () => {
            const { adapter, datagrams, warnings } = createStillChargingAdapter();

            adapter.stopCharging();
            for (let i = 0; i < 5; i++) {
                stopAfterInterval(adapter);
            }
            expect(datagrams).to.have.length(5);
            expect(warnings).to.have.length(5);

            // the last attempt also gets the full interval to take effect
            adapter.stopCharging();
            expect(warnings).to.have.length(5);

            stopAfterInterval(adapter);
            stopAfterInterval(adapter);
            expect(datagrams).to.have.length(5);
            expect(warnings).to.have.length(6);
            expect(warnings[5]).to.include('ignores stop');
        });

        it('sends nothing when charging is interrupted (state 5)', () => {
            const { adapter, datagrams } = createStillChargingAdapter();
            adapter.setStateInternal(adapter.stateWallboxState, 5);

            adapter.stopCharging();
            stopAfterInterval(adapter);

            expect(datagrams).to.deep.equal([]);
        });

        it('starts over when the wallbox leaves state 3', () => {
            const { adapter, datagrams } = createStillChargingAdapter();
            adapter.stopCharging();
            stopAfterInterval(adapter);

            fireStateChange(adapter, adapter.stateWallboxState, 5);
            expect(adapter.stopRetryAttempts).to.equal(0);
            expect(adapter.stopRetryTimestamp).to.equal(0);

            fireStateChange(adapter, adapter.stateWallboxState, 3);
            adapter.stopCharging();
            expect(datagrams).to.have.length(1);
        });

        it('starts over when the wallbox is enabled again', () => {
            const { adapter } = createStillChargingAdapter();
            adapter.stopCharging();
            stopAfterInterval(adapter);

            fireStateChange(adapter, adapter.stateWallboxEnabled, true);

            expect(adapter.stopRetryAttempts).to.equal(0);
            expect(adapter.stopRetryTimestamp).to.equal(0);
        });

        it('keeps the counter when the wallbox reports unchanged states', () => {
            const { adapter } = createStillChargingAdapter();
            adapter.stopCharging();
            stopAfterInterval(adapter);
            const timestamp = adapter.stopRetryTimestamp;

            fireStateChange(adapter, adapter.stateWallboxState, 3);
            fireStateChange(adapter, adapter.stateWallboxEnabled, false);

            expect(adapter.stopRetryAttempts).to.equal(1);
            expect(adapter.stopRetryTimestamp).to.equal(timestamp);
        });
    });
});

describe('issue #591 - state 5 recovery retries', () => {
    function createState5Adapter() {
        const adapter = createAdapter();
        adapter.setStateInternal(adapter.stateWallboxState, 5);
        adapter.setStateInternal(adapter.stateWallboxEnabled, true);
        adapter.setStateInternal(adapter.stateWallboxCurrent, 6000);
        adapter.isPvAutomaticsActive = () => true;

        const commands = [];
        adapter.sendUdpDatagram = message => commands.push(message);
        return { adapter, commands };
    }

    it('sends the first recovery command despite stale enabled/current states', () => {
        const { adapter, commands } = createState5Adapter();

        adapter.regulateWallbox(6000);

        expect(commands).to.deep.equal(['currtime 6000 1']);
        expect(adapter.state5RecoveryAttempts).to.equal(1);
    });

    it('retries after ten minutes, but stops after three sent attempts', () => {
        const { adapter, commands } = createState5Adapter();

        adapter.regulateWallbox(6000);
        adapter.regulateWallbox(6000);
        expect(commands).to.have.length(1);

        adapter.state5RecoveryLastAttempt = Date.now() - adapter.state5RecoveryInterval;
        adapter.regulateWallbox(6000);
        adapter.state5RecoveryLastAttempt = Date.now() - adapter.state5RecoveryInterval;
        adapter.regulateWallbox(6000);
        expect(commands).to.have.length(3);

        adapter.state5RecoveryLastAttempt = Date.now() - adapter.state5RecoveryInterval;
        adapter.regulateWallbox(6000);
        expect(commands).to.have.length(3);
        expect(adapter.state5RecoveryAttempts).to.equal(3);
    });
});

describe('issue #628 - PV automatics toggled on mid-session must not loop', () => {
    describe('isContinueDueToMinChargingTime', () => {
        it('returns true for a recent (stale) timestamp within minChargeSeconds', () => {
            const adapter = createAdapter();
            adapter.minChargeSeconds = 300;
            const now = new Date();
            const chargeTimestamp = new Date(now.getTime() - 60 * 1000); // 1 min ago
            expect(adapter.isContinueDueToMinChargingTime(now, chargeTimestamp)).to.equal(true);
        });

        it('returns false once the timestamp was cleared (null)', () => {
            const adapter = createAdapter();
            adapter.minChargeSeconds = 300;
            const now = new Date();
            expect(adapter.isContinueDueToMinChargingTime(now, null)).to.equal(false);
        });
    });

    describe('PV automatics off -> on re-anchors the minimum-charge-time timer', () => {
        it('clears a stale chargeTimestamp when PV automatics turns on during an active session', () => {
            const adapter = createAdapter();
            adapter.minChargeSeconds = 300;

            // Active charging session: chargeTimestamp was set in the past, within minChargeSeconds.
            const chargeTs = new Date(Date.now() - 60 * 1000);
            adapter.setStateInternal(adapter.stateChargeTimestamp, chargeTs.toString());

            // PV automatics is currently off.
            adapter.setStateInternal(adapter.statePvAutomatic, false);

            // Sanity: with the stale timestamp the override would keep charging alive.
            expect(adapter.isContinueDueToMinChargingTime(new Date(), adapter.getStateAsDate(adapter.stateChargeTimestamp))).to.equal(true);

            // User toggles PV automatics ON mid-session.
            firePvAutomaticChange(adapter, true);

            // Fix: the min-charge-time anchor was cleared, so the next regulation cycle with
            // negative surplus will reach stopCharging() instead of forcing getMinCurrent().
            expect(adapter.getStateAsDate(adapter.stateChargeTimestamp)).to.equal(null);
            expect(adapter.isContinueDueToMinChargingTime(new Date(), adapter.getStateAsDate(adapter.stateChargeTimestamp))).to.equal(false);
        });

        it('does not touch chargeTimestamp when there is no active session', () => {
            const adapter = createAdapter();
            adapter.minChargeSeconds = 300;
            adapter.setStateInternal(adapter.statePvAutomatic, false);
            // no chargeTimestamp set (session not running)

            firePvAutomaticChange(adapter, true);

            // No session means no anchor to begin with (null or never-set/undefined).
            // eslint-disable-next-line no-unused-expressions
            expect(adapter.getStateAsDate(adapter.stateChargeTimestamp) == null).to.be.true;
        });

        it('does not fire on startup / re-subscription when the value did not change', () => {
            const adapter = createAdapter();
            adapter.minChargeSeconds = 300;

            const chargeTs = new Date(Date.now() - 60 * 1000);
            adapter.setStateInternal(adapter.stateChargeTimestamp, chargeTs.toString());
            // PV automatics is already on (same value will be re-delivered).
            adapter.setStateInternal(adapter.statePvAutomatic, true);

            // Re-subscription delivers the identical value => oldValue == newValue => no change.
            firePvAutomaticChange(adapter, true);

            // The anchor must be preserved because this is not a genuine off->on transition.
            // (Date.toString() drops milliseconds, so compare to second precision.)
            expect(adapter.getStateAsDate(adapter.stateChargeTimestamp)).to.not.equal(null);
            expect(Math.floor(adapter.getStateAsDate(adapter.stateChargeTimestamp).getTime() / 1000)).to.equal(
                Math.floor(chargeTs.getTime() / 1000),
            );
        });

        it('does not clear the anchor when PV automatics is toggled OFF', () => {
            const adapter = createAdapter();
            adapter.minChargeSeconds = 300;

            const chargeTs = new Date(Date.now() - 60 * 1000);
            adapter.setStateInternal(adapter.stateChargeTimestamp, chargeTs.toString());
            adapter.setStateInternal(adapter.statePvAutomatic, true);

            firePvAutomaticChange(adapter, false);

            expect(adapter.getStateAsDate(adapter.stateChargeTimestamp)).to.not.equal(null);
        });
    });

    describe('full regulation cycle after the off -> on toggle must stop, not loop', () => {
        /**
         * Build a Kecontact instance whose leaf methods are stubbed so that a single
         * checkWallboxPower() cycle runs the PV (dynamic) charging branch with a strongly
         * negative surplus, reproducing the exact issue #628 scenario end to end.
         *
         * @returns {{adapter: object, commands: number[]}} the adapter and the list of
         *   milliAmpere values passed to regulateWallbox() during the cycle
         */
        function createFullCycleAdapter() {
            const adapter = createAdapter();

            adapter.minChargeSeconds = 300; // 5 min minimum charge time, > 0
            adapter.minConsumptionSeconds = 0; // no grid-consumption hold
            adapter.underusage = 0; // no under-usage tolerance
            adapter.minAmperage = 6000;
            adapter.isMaxPowerCalculation = false;
            adapter.isPassive = false; // PV-automatics user, not passive mode
            adapter.lastCalculating = null; // force a real calculation this cycle
            adapter.intervalCalculating = 25 * 1000;
            adapter.maxGridPowerActive = false;
            adapter.maxAmperageActive = false;
            adapter.config = { authChargingTime: 0, lessInfoLogs: false };

            // The off -> on toggle runs the handler and then forceUpdateOfCalculation(); drive the
            // real regulation cycle directly so the top-of-function re-anchor guard is exercised.
            adapter.forceUpdateOfCalculation = () => adapter.checkWallboxPower();

            // Leaf stubs describing: PV automatics active, vehicle plugged and physically charging,
            // dynamic (PV) charging branch, no 1p/3p automatic, no battery-minimum strategy, and a
            // strongly negative surplus so the computed amperage is far below the minimum.
            adapter.getMaxCurrent = () => 16000;
            adapter.getMinCurrent = () => 6000;
            adapter.get1p3pPhases = () => 3;
            adapter.getMaxCurrentEnWG = () => -1;
            adapter.getTotalPowerAvailable = () => 0;
            adapter.check1p3pSwitching = () => false;
            adapter.has1P3PAutomatic = () => false;
            adapter.isUsingBatteryForMinimumChargingOfVehicle = () => false;
            adapter.isPvAutomaticsActive = () => true;
            adapter.isVehiclePlugged = () => true;
            adapter.isVehicleCharging = () => true; // > 1000 W at the toggle instant
            adapter.isDynamicChargingActive = () => true;
            adapter.getSurplusWithoutWallbox = () => -4000; // hard-negative grid draw
            adapter.getAmperage = () => -6000; // negative amperage => below minimum
            adapter.getVehicleSoC = () => adapter.NO_SOC_DEFINED;
            adapter.isNoChargingDueToInteruptedStateOfWallbox = () => false;
            adapter.set1p3pSwitching = () => false;
            adapter.isX2PhaseSwitch = () => false;
            const datagrams = [];
            adapter.sendUdpDatagram = (...args) => datagrams.push(args);

            const commands = [];
            adapter.regulateWallbox = milliAmpere => commands.push(milliAmpere);

            return { adapter, commands, datagrams };
        }

        it('disables charging instead of forcing getMinCurrent() on the first post-toggle cycle', () => {
            const { adapter, commands, datagrams } = createFullCycleAdapter();

            // Active session started with PV automatics OFF: chargeTimestamp set in the past but
            // still within minChargeSeconds, and chargingToBeStarted latched true (the max-power
            // branch sets it at the end of each cycle).
            const chargeTs = new Date(Date.now() - 60 * 1000);
            adapter.setStateInternal(adapter.stateChargeTimestamp, chargeTs.toString());
            adapter.setStateInternal(adapter.statePvAutomatic, false);
            adapter.setStateInternal(adapter.stateWallboxEnabled, true);
            adapter.setStateInternal(adapter.stateWallboxCurrent, 6000);
            adapter.chargingToBeStarted = true;

            // User toggles PV automatics ON mid-session -> handler + one regulation cycle.
            firePvAutomaticChange(adapter, true);

            // The current is active, so stopCharging() disables the wallbox with ena 0 rather
            // than regulating to zero. Without the timestamp fix it would keep charging at 6000.
            expect(datagrams).to.deep.equal([['ena 0', true]]);
            expect(commands).to.not.include(6000);

            // The PV toggle handler cleared the stale minimum-charge-time anchor.
            expect(adapter.getStateAsDate(adapter.stateChargeTimestamp)).to.equal(null);
        });
    });
});

describe('no vehicle plugged -> regulation loop must not run (PV automatics)', () => {
    /**
     * Build a Kecontact instance for the exact bug scenario: PV (surplus) automatics active,
     * NO vehicle plugged in (wallbox rebooted after a power-cut). A single checkWallboxPower()
     * cycle must NOT issue any stop/'currtime 0' command nor disable the box.
     *
     * @returns {{adapter: object, regulateCalls: (number|string)[], datagrams: string[]}}
     */
    function createNoVehicleAdapter() {
        const adapter = createAdapter();

        adapter.minChargeSeconds = 300;
        adapter.minConsumptionSeconds = 0;
        adapter.underusage = 0;
        adapter.minAmperage = 6000;
        adapter.isMaxPowerCalculation = false;
        adapter.isPassive = false;
        adapter.lastCalculating = null; // force a real calculation this cycle
        adapter.intervalCalculating = 25 * 1000;
        adapter.maxGridPowerActive = false;
        adapter.maxAmperageActive = false;
        adapter.config = { authChargingTime: 0, lessInfoLogs: false };

        adapter.getMaxCurrent = () => 16000;
        adapter.getMinCurrent = () => 6000;
        adapter.get1p3pPhases = () => 3;
        adapter.getMaxCurrentEnWG = () => -1;
        adapter.check1p3pSwitching = () => false;
        adapter.isPvAutomaticsActive = () => true;
        adapter.isVehiclePlugged = () => false; // no car connected
        adapter.isVehicleCharging = () => false; // 0 W, nothing plugged
        adapter.getSurplusWithoutWallbox = () => -4000;
        adapter.isX2PhaseSwitch = () => false;

        const regulateCalls = [];
        adapter.regulateWallbox = milliAmpere => regulateCalls.push(milliAmpere);
        const datagrams = [];
        adapter.sendUdpDatagram = message => datagrams.push(message);
        adapter.set1p3pSwitching = value => regulateCalls.push(`1p3p:${value}`);

        return { adapter, regulateCalls, datagrams };
    }

    it('does not send a stop command when no vehicle is plugged', () => {
        const { adapter, regulateCalls, datagrams } = createNoVehicleAdapter();

        adapter.checkWallboxPower();

        // stopCharging() may run for a zero calculated current, but the disabled wallbox
        // must not receive any command.
        expect(regulateCalls).to.not.include(0); // no currtime-0 regulate
        expect(datagrams).to.not.include('currtime 0 1'); // no stop datagram sent
        expect(datagrams).to.not.include('ena 0'); // no wallbox-disable command sent
    });

    it('still regulates normally once a vehicle is plugged in (control case)', () => {
        const { adapter, regulateCalls } = createNoVehicleAdapter();

        // Same PV-automatics setup, but now a vehicle is plugged with positive surplus.
        adapter.isVehiclePlugged = () => true;
        adapter.isDynamicChargingActive = () => true;
        adapter.has1P3PAutomatic = () => false;
        adapter.isUsingBatteryForMinimumChargingOfVehicle = () => false;
        adapter.getVehicleSoC = () => adapter.NO_SOC_DEFINED;
        adapter.getAmperage = () => 8000; // plenty of surplus -> above minimum

        adapter.checkWallboxPower();

        // Regulation ran with a non-zero current, proving normal behaviour is untouched.
        expect(regulateCalls).to.include(8000);
    });
});
describe('failsafe mode for §14a EnWG', () => {
    /**
     * Create an adapter with failsafe option and collect all datagrams sent to the wallbox
     *
     * @param {boolean} failsafeEnWG value of config option
     * @returns {object} the configured adapter instance with array 'datagrams'
     */
    function createFailsafeAdapter(failsafeEnWG) {
        const adapter = createAdapter();
        adapter.config = { failsafeEnWG };
        adapter.datagrams = [];
        adapter.sendUdpDatagram = (...args) => adapter.datagrams.push(args);
        return adapter;
    }
    /**
     * Set state values of a wallbox reporting failsafe settings and its enable states
     *
     * @param {object} adapter the adapter instance
     * @param {object} values state values to set
     */
    function setWallboxStates(adapter, values) {
        const defaults = {
            timeoutFailsafe: 60,
            currentFailsafe: 0,
            enableSys: true,
            enableUser: true,
            maxCurrent: 16000,
            currentUser: 16000,
            input: true,
            'DIP-Sw1': '0xa2',
        };
        const all = Object.assign(defaults, values);
        for (const id of Object.keys(all)) {
            adapter.setStateInternal(id, all[id]);
        }
    }
    describe('checkFailsafe - configuration of wallbox', () => {
        it('activates failsafe with 60 s, 0 mA, saved, if wallbox has other settings', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, { timeoutFailsafe: 0 });
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([['failsafe 60 0 1', true]]);
        });
        it('activates failsafe, if only the failsafe current differs', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, { currentFailsafe: 6000 });
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([['failsafe 60 0 1', true]]);
        });
        it('sends nothing, if wallbox already has the settings', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, {});
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([]);
        });
        it('sends nothing, if settings of wallbox are not yet known', () => {
            const adapter = createFailsafeAdapter(true);
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([]);
        });
        it('deactivates failsafe, if option is off but wallbox has failsafe active', () => {
            const adapter = createFailsafeAdapter(false);
            setWallboxStates(adapter, {});
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([['failsafe 0 0 1', true]]);
        });
        it('sends nothing, if option is off and failsafe of wallbox is already off', () => {
            const adapter = createFailsafeAdapter(false);
            setWallboxStates(adapter, { timeoutFailsafe: 0 });
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([]);
        });
    });
    describe('checkFailsafe - recovery from triggered failsafe', () => {
        const failsafeTriggered = { enableSys: false, enableUser: false, maxCurrent: 0 };
        it('enables the wallbox and sets the current again', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, failsafeTriggered);
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([
                ['ena 1', true],
                ['curr 16000', true],
            ]);
            expect(adapter.disabledByAdapter).to.equal(false);
        });
        it('does nothing, if wallbox was disabled by the adapter itself', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, failsafeTriggered);
            adapter.disabledByAdapter = true;
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([]);
        });
        it('does not set a current below 6000 mA', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, Object.assign({ currentUser: 0 }, failsafeTriggered));
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([['ena 1', true]]);
        });
        it('does nothing, if wallbox is enabled by system', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, { maxCurrent: 0 });
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([]);
        });
        it('does nothing, if offered current is not the failsafe current', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, { enableSys: false, maxCurrent: 6000 });
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([]);
        });
        it('does nothing, if wallbox is disabled by open input X1 (DSW1.1 on)', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, Object.assign({ input: false, 'DIP-Sw1': '0xa2' }, failsafeTriggered));
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([]);
        });
        it('recovers, if input X1 is closed (DSW1.1 on)', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, Object.assign({ input: true, 'DIP-Sw1': '0xa2' }, failsafeTriggered));
            adapter.checkFailsafe();
            expect(adapter.datagrams.length).to.equal(2);
        });
        it('recovers, if input X1 is open but not used (DSW1.1 off)', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, Object.assign({ input: false, 'DIP-Sw1': '0x24' }, failsafeTriggered));
            adapter.checkFailsafe();
            expect(adapter.datagrams.length).to.equal(2);
        });
        it('does not recover, if option is off', () => {
            const adapter = createFailsafeAdapter(false);
            setWallboxStates(adapter, Object.assign({ timeoutFailsafe: 0 }, failsafeTriggered));
            adapter.checkFailsafe();
            expect(adapter.datagrams).to.deep.equal([]);
        });
    });
    describe('sendFailsafeHeartbeat', () => {
        it('sends enable state "on" of the wallbox', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, { enableUser: true });
            adapter.sendFailsafeHeartbeat();
            expect(adapter.datagrams).to.deep.equal([['ena 1', true]]);
        });
        it('sends enable state "off" of the wallbox without enabling it', () => {
            const adapter = createFailsafeAdapter(true);
            setWallboxStates(adapter, { enableUser: false });
            adapter.sendFailsafeHeartbeat();
            expect(adapter.datagrams).to.deep.equal([['ena 0', true]]);
        });
    });
});

describe('configuration and robustness', () => {
    describe('configured addPower', () => {
        it('overwrites a stored automatic.addPower when the config value is 0', () => {
            const adapter = createAdapter();
            adapter.config = { stateSurplus: 'foreign.surplus', addPower: 0 };
            adapter.getForeignState = (id, callback) => callback(null, { val: 0, ack: true });
            adapter.subscribeForeignStates = () => {};
            adapter.setStateInternal(adapter.stateAddPower, -1000);

            adapter.checkConfig();

            expect(adapter.getStateInternal(adapter.stateAddPower)).to.equal(0);
        });

        it('writes the configured addPower to the state', () => {
            const adapter = createAdapter();
            adapter.config = { stateSurplus: 'foreign.surplus', addPower: 500 };
            adapter.getForeignState = (id, callback) => callback(null, { val: 0, ack: true });
            adapter.subscribeForeignStates = () => {};
            adapter.setStateInternal(adapter.stateAddPower, -1000);

            adapter.checkConfig();

            expect(adapter.getStateInternal(adapter.stateAddPower)).to.equal(500);
        });
    });

    describe('getStateAsDate', () => {
        it('returns null instead of 0, false or an invalid date', () => {
            const adapter = createAdapter();
            for (const value of [0, false, '', '   ', null, undefined, 'not a date']) {
                adapter.setStateInternal(adapter.stateChargeTimestamp, value);
                expect(adapter.getStateAsDate(adapter.stateChargeTimestamp), `value ${String(value)}`).to.equal(null);
            }
        });

        it('returns a Date for a valid timestamp', () => {
            const adapter = createAdapter();
            adapter.setStateInternal(adapter.stateChargeTimestamp, '2026-01-02T03:04:05.000Z');

            const result = adapter.getStateAsDate(adapter.stateChargeTimestamp);

            expect(result).to.be.instanceOf(Date);
            expect(result.toISOString()).to.equal('2026-01-02T03:04:05.000Z');
        });
    });

    describe('wallbox reports with numeric ID', () => {
        it('processes a history report with numeric ID instead of crashing', async () => {
            const adapter = createAdapter();

            await adapter.handleJsonMessage({ ID: 100, 'Session ID': 4711 });
            await adapter.handleJsonMessage({ ID: 101, 'Session ID': 4712 });

            expect(adapter.getStateInternal(adapter.stateSessionId)).to.equal(4711);
        });

        it('runs the calculation for report 3 with numeric ID', async () => {
            const adapter = createAdapter();
            let calculations = 0;
            adapter.checkWallboxPower = () => calculations++;

            await adapter.handleJsonMessage({ ID: 3, U1: 230 });
            await adapter.handleJsonMessage({ ID: '3', U1: 230 });

            expect(calculations).to.equal(2);
        });
    });

    describe('isReducedChargingBecause1p3p', () => {
        it('warns only once per unexpected switch value', () => {
            const adapter = createAdapter();
            adapter.config = {};
            adapter.stateFor1p3pCharging = 'foreign.switch';
            adapter.valueFor1pCharging = false;
            adapter.valueFor3pCharging = true;
            const warns = [];
            adapter.log.warn = message => warns.push(message);
            adapter.setStateInternal('foreign.switch', null);

            for (let i = 0; i < 5; i++) {
                expect(adapter.isReducedChargingBecause1p3p()).to.equal(false);
            }
            expect(warns.length).to.equal(1);

            adapter.setStateInternal('foreign.switch', 'bogus');
            adapter.isReducedChargingBecause1p3p();
            adapter.isReducedChargingBecause1p3p();
            expect(warns.length).to.equal(2);

            adapter.setStateInternal('foreign.switch', true);
            expect(adapter.isReducedChargingBecause1p3p()).to.equal(false);
            adapter.setStateInternal('foreign.switch', 'bogus');
            adapter.isReducedChargingBecause1p3p();
            expect(warns.length).to.equal(3);
        });
    });
});
