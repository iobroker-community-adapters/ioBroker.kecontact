'use strict';

/**
 * Pure, adapter-independent helpers extracted from main.js.
 *
 * Everything in this module is free of ioBroker state, logging and I/O, so it
 * can be unit-tested without the adapter runtime. The Kecontact class keeps
 * thin wrapper methods with the original names (e.g. getNumber, getAmperage)
 * and delegates to these functions.
 */

/**
 * Whether a configured state id actually names a foreign state.
 *
 * @param {unknown} stateValue value taken from the adapter config
 * @returns {boolean} true if the value looks like a usable state id
 */
function isForeignStateSpecified(stateValue) {
    return typeof stateValue === 'string' && stateValue !== '' && stateValue !== '[object Object]';
}

/**
 * Coerce a value to a number, defaulting to 0 for falsy or non-numeric input.
 *
 * @param {unknown} value value to convert
 * @returns {number} numeric value or 0
 */
function toNumber(value) {
    if (!value) {
        return 0;
    }
    if (typeof value === 'number') {
        return value;
    }
    const parsed = parseFloat(String(value));
    return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Coerce a value to a boolean. VIS boolean controls may deliver 0/1 instead
 * of false/true, which is repaired here.
 *
 * @param {unknown} value value to convert
 * @returns {boolean} boolean value
 */
function toBoolean(value) {
    if (typeof value != 'boolean') {
        return value === 1;
    }
    return value;
}

/**
 * Round an amperage to a multiple of the configured amperage delta.
 *
 * @param {number} amperage amperage in mA
 * @param {number} delta step size in mA
 * @param {boolean} [forceRoundOff] round down instead of commercially
 * @returns {number} rounded amperage
 */
function roundAmperage(amperage, delta, forceRoundOff = false) {
    if (!Number.isFinite(amperage) || !Number.isFinite(delta) || delta <= 0) {
        return 0;
    }
    if (forceRoundOff === true) {
        return Math.floor(amperage / delta) * delta;
    }
    return Math.round(amperage / delta) * delta;
}

/**
 * Convert available power to a charging amperage for the given phase count.
 * A negative addPower reserves power for other consumers.
 *
 * @param {number} power available power in watts
 * @param {number} phases number of phases to charge with
 * @param {number} voltage mains voltage
 * @param {number} addPower additional grid consumption allowed (negative reserves power)
 * @param {number} delta amperage step size in mA
 * @param {boolean} [forceRoundOff] round down instead of commercially
 * @returns {number} amperage in mA, rounded to the amperage delta
 */
function powerToAmperage(power, phases, voltage, addPower, delta, forceRoundOff = false) {
    if (
        !Number.isFinite(power) ||
        !Number.isFinite(phases) ||
        phases <= 0 ||
        !Number.isFinite(voltage) ||
        voltage <= 0
    ) {
        return 0;
    }
    const reserve = addPower < 0 ? -addPower : 0;
    const curr = Math.max(0, (((power - reserve) / voltage) * 1000) / phases);
    return roundAmperage(curr, delta, forceRoundOff);
}

/**
 * Whether the given timestamp lies within the minimum-time window.
 *
 * @param {unknown} now current time
 * @param {unknown} timestamp start of the minimum-time window
 * @param {number} minSeconds minimum time in seconds
 * @returns {boolean} true if the window has not elapsed yet
 */
function isWithinMinTime(now, timestamp, minSeconds) {
    if (!Number.isFinite(minSeconds) || minSeconds <= 0 || timestamp == null) {
        return false;
    }
    if (
        !(now instanceof Date) ||
        !(timestamp instanceof Date) ||
        Number.isNaN(now.getTime()) ||
        Number.isNaN(timestamp.getTime())
    ) {
        return false;
    }
    return (now.getTime() - timestamp.getTime()) / 1000 < minSeconds;
}

/**
 * Clamp a phase count to the physically possible range of 1 to 3 phases.
 *
 * @param {unknown} phases requested phase count
 * @returns {number} phase count clamped to 1..3
 */
function clampPhaseCount(phases) {
    const numericPhases = Number(phases);
    if (!Number.isFinite(numericPhases)) {
        return 1;
    }
    const rounded = Math.round(numericPhases);
    if (rounded <= 0) {
        return 1;
    }
    if (rounded > 3) {
        return 3;
    }
    return rounded;
}

/**
 * Whether a resolved host address is unusable for a wallbox (unspecified or loopback).
 *
 * @param {unknown} address resolved IPv4 address
 * @returns {boolean} true if the address must not be used
 */
function isUnusableHostAddress(address) {
    return typeof address !== 'string' || address === '0.0.0.0' || address.startsWith('127.');
}

/**
 * Human-readable description of a maximum-grid-power value, falling back to
 * the configured value (or "no limitation") when the dynamic value is 0.
 *
 * @param {unknown} value dynamic maximum grid power value
 * @param {number} configMaxPower maximum grid power from the adapter config
 * @returns {string} description of the effective limitation
 */
function describeMaxGridPowerValue(value, configMaxPower) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue) || numericValue <= 0) {
        return configMaxPower > 0 ? `${configMaxPower} W (from config)` : 'no limitation';
    }
    return `${numericValue} W`;
}

/**
 * Definitions of the per-session history states created by createHistory().
 * Each entry describes one state below `Sessions.Session_<index>`; the
 * `udpKey` suffix is appended to the padded session index to form the
 * `native.udpKey` used to map incoming wallbox reports.
 *
 * @returns {Array<object>} fresh array of state definitions
 */
function getSessionStateDefinitions() {
    const numberState = (name, desc, unit, udpKey, udpMultiplier) => ({
        common: { name, type: 'number', role: 'value', read: true, write: false, desc, ...(unit ? { unit } : {}) },
        native: { udpKey, ...(udpMultiplier !== undefined ? { udpMultiplier } : {}) },
    });
    const stringState = (name, desc, role, udpKey) => ({
        common: { name, type: 'string', role, read: true, write: false, desc },
        native: { udpKey },
    });
    return [
        {
            suffix: 'json',
            ...stringState('Raw json string from Wallbox', 'RAW_Json message', 'json', 'json'),
        },
        {
            suffix: 'sessionid',
            ...numberState('SessionID of Charging Session', 'unique Session ID', null, 'Session ID'),
        },
        {
            suffix: 'currentHardware',
            ...numberState(
                'Maximum Current of Hardware',
                'Maximum Current that can be supported by hardware',
                'mA',
                'Curr HW',
            ),
        },
        {
            suffix: 'eStart',
            ...numberState(
                'Energy Counter Value at Start',
                'Total Energy Consumption at beginning of Charging Session',
                'Wh',
                'E start',
                0.1,
            ),
        },
        {
            suffix: 'ePres',
            ...numberState(
                'Charged Energy in Current Session',
                'Energy Transfered in Current Charging Session',
                'Wh',
                'E pres',
                0.1,
            ),
        },
        {
            suffix: 'started_s',
            ...numberState(
                'Time or Systemclock at Charging Start in Seconds',
                'Systemclock since System Startup at Charging Start',
                's',
                'started[s]',
            ),
        },
        {
            suffix: 'ended_s',
            ...numberState(
                'Time or Systemclock at Charging End in Seconds',
                'Systemclock since System Startup at Charging End',
                's',
                'ended[s]',
            ),
        },
        {
            suffix: 'started',
            ...stringState('Time at Start of Charging', 'Time at Charging Session Start', 'date', 'started'),
        },
        {
            suffix: 'ended',
            ...stringState('Time at End of Charging', 'Time at Charging Session End', 'date', 'ended'),
        },
        {
            suffix: 'reason',
            ...numberState('Reason for End of Session', 'Reason for End of Charging Session', null, 'reason'),
        },
        {
            suffix: 'timeQ',
            ...numberState('Time Sync Quality', 'Time Synchronisation Mode', null, 'timeQ'),
        },
        {
            suffix: 'rfid_tag',
            ...stringState(
                'RFID Tag of Card used to Start/Stop Session',
                'RFID Token used for Charging Session',
                'text',
                'RFID tag',
            ),
        },
        {
            suffix: 'rfid_class',
            ...stringState(
                'RFID Class of Card used to Start/Stop Session',
                'RFID Class used for Session',
                'text',
                'RFID class',
            ),
        },
        {
            suffix: 'serial',
            ...stringState('Serialnumber of Device', 'Serial Number of Device', 'text', 'Serial'),
        },
        {
            suffix: 'sec',
            ...numberState(
                'Current State of Systemclock',
                'Current State of System Clock since Startup of Device',
                null,
                'Sec',
            ),
        },
    ];
}

module.exports = {
    isForeignStateSpecified,
    toNumber,
    toBoolean,
    roundAmperage,
    powerToAmperage,
    isWithinMinTime,
    clampPhaseCount,
    isUnusableHostAddress,
    describeMaxGridPowerValue,
    getSessionStateDefinitions,
};
