'use strict';

/**
 * Charging session bookkeeping and actuation of the wallbox: start and finish
 * of a session, saving the session data, stopping the charging process
 * (including the retry when the wallbox ignores the stop) and setting the
 * current for the wallbox.
 *
 * Extracted from main.js. The functions take the adapter instance as first
 * parameter. The Kecontact class keeps thin wrapper methods with the original
 * names and delegates to this module.
 */

/**
 * Clear the timestamps that mark the start of a charging session.
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function resetChargingSessionData(adapter) {
    adapter.setStateAck(adapter.stateChargeTimestamp, null);
    adapter.setStateAck(adapter.stateConsumptionTimestamp, null);
}

/**
 * Copy the data of the finished charging session into the "last charge" states.
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function saveChargingSessionData(adapter) {
    const plugTimestamp = adapter.getStateAsDate(adapter.statePlugTimestamp);
    if (plugTimestamp == null) {
        adapter.setStateAck(adapter.stateLastChargeStart, null);
    } else {
        adapter.setStateAck(adapter.stateLastChargeStart, plugTimestamp.toString());
    }
    adapter.setStateAck(adapter.stateLastChargeFinish, new Date().toString());
    adapter.setStateAck(
        adapter.stateLastChargeAmount,
        adapter.getStateDefault0(adapter.stateWallboxChargeAmount) / 1000,
    );
}

/**
 * Start a new charging session: reset the session timestamps and the data that
 * belongs to the previous session.
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function initChargingSession(adapter) {
    adapter.resetChargingSessionData();
    adapter.setStateAck(adapter.statePlugTimestamp, new Date().toString());
    adapter.setStateAck(adapter.stateAuthPlugTimestamp, null);
    adapter.setStateAck(adapter.stateSessionId, null);
    adapter.setStateAck(adapter.stateRfidTag, null);
    adapter.setStateAck(adapter.stateRfidClass, null);
    adapter.displayChargeMode();
}

/**
 * Finish the current charging session: save its data and reset the timestamps.
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function finishChargingSession(adapter) {
    adapter.saveChargingSessionData();
    adapter.setStateAck(adapter.statePlugTimestamp, null);
    adapter.setStateAck(adapter.stateAuthPlugTimestamp, null);
    adapter.resetChargingSessionData();
}

/**
 * Stop charging at the wallbox.
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function stopCharging(adapter) {
    // only stop charging when wallbox is currently allowed to charge
    // if wallbox is currently not allowed to charge, skip the stop process, so that we do NOT spam
    // stopCharging()/'currtime 0 1'
    // exception: wallbox is still charging although it is disabled, then the stop is repeated (issue #662)
    if (adapter.getStateDefaultFalse(adapter.stateWallboxEnabled)) {
        if (adapter.getStateDefault0(adapter.stateWallboxCurrent) > 0) {
            adapter.disabledByAdapter = true;
            adapter.sendUdpDatagram(`ena 0`, true);
            adapter.log.info(`disable charging station due to current 0`);
        } else {
            adapter.regulateWallbox(0);
            adapter.resetChargingSessionData();
        }
    } else if (adapter.getStateDefault0(adapter.stateWallboxState) == 3) {
        retryStopCharging(adapter);
    }
}

/**
 * Repeats 'ena 0' for a limited number of times, if the wallbox is still charging although it is already disabled
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function retryStopCharging(adapter) {
    if (adapter.stopRetryTimestamp == 0) {
        // give wallbox some time to process the stop
        adapter.stopRetryTimestamp = Date.now();
        return;
    }
    if (
        adapter.stopRetryAttempts > adapter.stopRetryMaxAttempts ||
        Date.now() - adapter.stopRetryTimestamp < adapter.stopRetryInterval
    ) {
        return;
    }
    adapter.stopRetryAttempts++;
    if (adapter.stopRetryAttempts > adapter.stopRetryMaxAttempts) {
        // exceeding the maximum also ensures that this warning is only logged once
        adapter.log.warn(
            `wallbox ignores stop of charging, giving up after ${adapter.stopRetryMaxAttempts} additional attempts`,
        );
        return;
    }
    adapter.stopRetryTimestamp = Date.now();
    adapter.disabledByAdapter = true;
    adapter.sendUdpDatagram(`ena 0`, true);
    adapter.log.warn(
        `wallbox is still charging although it is disabled, stop charging again (attempt ${adapter.stopRetryAttempts} of ${adapter.stopRetryMaxAttempts})`,
    );
}

/**
 * Reset the retry counter for repeated stop commands.
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function resetStopRetry(adapter) {
    adapter.stopRetryAttempts = 0;
    adapter.stopRetryTimestamp = 0;
}

/**
 * Send the given current to the wallbox, if it differs from the current one.
 *
 * @param {object} adapter adapter instance
 * @param {number} milliAmpere current to set in mA, 0 stops charging
 * @returns {void}
 */
function regulateWallbox(adapter, milliAmpere) {
    let oldValue = 0;
    if (
        adapter.getStateDefaultFalse(adapter.stateWallboxEnabled) ||
        adapter.getStateDefault0(adapter.stateWallboxState) == 3
    ) {
        oldValue = adapter.getStateDefault0(adapter.stateWallboxCurrent);
    }

    if (adapter.isNoChargingDueToInteruptedStateOfWallbox(milliAmpere)) {
        if (milliAmpere > 0) {
            adapter.log.debug('No charging due to interupted charging station');
        }
        return;
    }

    const isState5RecoveryAttempt =
        milliAmpere > 0 && adapter.isPvAutomaticsActive() && adapter.getStateDefault0(adapter.stateWallboxState) == 5;
    if (isState5RecoveryAttempt) {
        oldValue = 0;
    }

    if (milliAmpere != oldValue) {
        if (milliAmpere == 0) {
            adapter.log.info(`stop charging ${adapter.isMaxPowerCalculation === true ? ' (maxPower)' : ''}`);
        } else if (oldValue == 0) {
            adapter.log.info(
                `(re)start charging with ${milliAmpere}mA${adapter.isMaxPowerCalculation === true ? ' (maxPower)' : ''}`,
            );
        } else {
            const text = `regulate wallbox from ${oldValue} to ${milliAmpere}mA${
                adapter.isMaxPowerCalculation === true ? ' (maxPower)' : ''
            }`;
            if (adapter.isMaxPowerCalculation === true && !adapter.isVehiclePlugged()) {
                adapter.log.debug(text);
            } else {
                adapter.logInfoOrDebug(text);
            }
        }
        adapter.sendUdpDatagram(`currtime ${milliAmpere} 1`, true);
        if (isState5RecoveryAttempt) {
            adapter.state5RecoveryAttempts++;
            adapter.state5RecoveryLastAttempt = Date.now();
        }
    }
}

module.exports = {
    finishChargingSession,
    initChargingSession,
    regulateWallbox,
    resetChargingSessionData,
    resetStopRetry,
    retryStopCharging,
    saveChargingSessionData,
    stopCharging,
};
