'use strict';

/**
 * Failsafe mode of the wallbox (german §14a EnWG): configuration of the
 * failsafe settings, detection of a triggered failsafe and the heartbeat that
 * keeps the wallbox from entering failsafe mode.
 *
 * Extracted from main.js. The functions take the adapter instance as first
 * parameter. The Kecontact class keeps thin wrapper methods with the original
 * names and delegates to this module.
 */

/**
 * Sets failsafe settings of wallbox (stored persistently) according to config, if they differ from the wallbox values
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function checkFailsafe(adapter) {
    const timeout = adapter.getStateInternal(adapter.stateWallboxTimeoutFailsafe);
    const current = adapter.getStateInternal(adapter.stateWallboxCurrentFailsafe);
    if (timeout == null || current == null) {
        return;
    }
    if (adapter.config.failsafeEnWG === true) {
        if (
            adapter.getNumber(timeout) !== adapter.failsafeTimeout ||
            adapter.getNumber(current) !== adapter.failsafeCurrent
        ) {
            adapter.log.info(`activating failsafe with timeout of ${adapter.failsafeTimeout} seconds`);
            adapter.sendUdpDatagram(`failsafe ${adapter.failsafeTimeout} ${adapter.failsafeCurrent} 1`, true);
        } else if (isFailsafeTriggered(adapter) && !adapter.disabledByAdapter && !isDisabledByX1(adapter)) {
            adapter.log.info('wallbox is in failsafe mode, enable it again');
            adapter.disabledByAdapter = false;
            adapter.sendUdpDatagram('ena 1', true);
            const currentUser = adapter.getStateDefault0(adapter.stateWallboxCurrent);
            if (currentUser >= 6000) {
                adapter.sendUdpDatagram(`curr ${currentUser}`, true);
            }
        }
    } else if (adapter.getNumber(timeout) !== 0) {
        adapter.log.info('deactivating failsafe');
        adapter.sendUdpDatagram('failsafe 0 0 1', true);
    }
}

/**
 * Check, if the wallbox is in failsafe mode (not enabled by system and offered current is the failsafe current)
 *
 * @param {object} adapter adapter instance
 * @returns {boolean} true, if failsafe mode was triggered
 */
function isFailsafeTriggered(adapter) {
    return (
        !adapter.getStateDefaultFalse(adapter.stateWallboxEnabledBySystem) &&
        adapter.getStateDefault0(adapter.stateWallboxOfferedCurrent) ===
            adapter.getStateDefault0(adapter.stateWallboxCurrentFailsafe)
    );
}

/**
 * Check, if the wallbox is disabled by the input X1 (DSW1.1 is on and X1 is open)
 *
 * @param {object} adapter adapter instance
 * @returns {boolean} true, if wallbox is disabled by X1
 */
function isDisabledByX1(adapter) {
    const dipSwitch1 = parseInt(adapter.getStateInternal(adapter.stateWallboxDipSwitch1), 16);
    return (dipSwitch1 & adapter.dipSwitchX1) !== 0 && !adapter.getStateDefaultFalse(adapter.stateX1input);
}

/**
 * Sends enable state to wallbox regularly to prevent wallbox from failsafe mode
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function sendFailsafeHeartbeat(adapter) {
    // 'ena' with the current state of the wallbox resets the failsafe timer without changing anything
    adapter.sendUdpDatagram(`ena ${adapter.getStateDefaultFalse(adapter.stateWallboxEnabled) ? 1 : 0}`, true);
    adapter.log.debug('failsafe heartbeat sent');
}

module.exports = {
    checkFailsafe,
    isDisabledByX1,
    isFailsafeTriggered,
    sendFailsafeHeartbeat,
};
