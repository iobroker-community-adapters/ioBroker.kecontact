'use strict';

/**
 * Wallbox identification (model / series) and firmware update check.
 *
 * Extracted from main.js. The functions take the adapter instance as first
 * parameter because they use its logging, state cache and configuration. The
 * Kecontact class keeps thin wrapper methods with the original names and
 * delegates to this module.
 */

const axios = require('axios');
const I18n = require('@iobroker/adapter-core').I18n;

/**
 * Log a warning about the wallbox only once.
 *
 * @param {object} adapter adapter instance
 * @param {string} message warning text
 * @returns {void}
 */
function sendWallboxWarning(adapter, message) {
    if (!adapter.wallboxWarningSent) {
        adapter.log.warn(message);
        adapter.wallboxWarningSent = true;
    }
}

/**
 * Send an error to the log and, if available, to the sentry plugin.
 *
 * @param {object} adapter adapter instance
 * @param {string} msg message to report
 * @returns {void}
 */
function sendSentryMessage(adapter, msg) {
    adapter.log.error(msg);
    if (adapter.supportsFeature && adapter.supportsFeature('PLUGINS')) {
        const sentryInstance = adapter.getPluginInstance('sentry');
        if (sentryInstance) {
            sentryInstance.getSentryObject().captureException(msg);
        }
    }
}

/**
 * Determine the wallbox model from the product id reported by the wallbox.
 *
 * @param {object} adapter adapter instance
 * @returns {number} model constant (MODEL_P20, MODEL_P30, MODEL_BMW), -1 if unknown, 0 if not recognized
 */
function getWallboxModel(adapter) {
    const type = adapter.getStateInternal(adapter.stateProduct);
    if (typeof type !== 'string') {
        return -1;
    }
    if (type.startsWith('KC-P20')) {
        return adapter.MODEL_P20;
    }
    if (type.startsWith('KC-P30') && type.slice(15, 16) == '-') {
        return adapter.MODEL_P30;
    }
    if (type.startsWith('BMW-10') && type.slice(15, 16) == '-') {
        return adapter.MODEL_BMW;
    }
    return 0;
}

/**
 * Determine the wallbox series (type) from the product id reported by the wallbox.
 *
 * @param {object} adapter adapter instance
 * @returns {number} type constant (TYPE_*_SERIES, TYPE_D_EDITION), 0 if unknown
 */
function getWallboxType(adapter) {
    const type = adapter.getStateInternal(adapter.stateProduct);
    switch (getWallboxModel(adapter)) {
        case -1:
            return 0;
        case adapter.MODEL_P20:
            switch (type.slice(13, 14)) {
                case '0':
                    return adapter.TYPE_E_SERIES;
                case '1':
                    sendWallboxWarning(adapter, 'KeContact P20 b-series will not be supported!');
                    return adapter.TYPE_B_SERIES;
                case '2': // c-series
                case '3': // c-series + PLC (only P20)
                case 'A': // c-series + WLAN
                case 'K': // Dienstwagen-Wallbox / Company Car Wall Box MID / Art.no. 126 389
                    return adapter.TYPE_C_SERIES;
                case 'B': // x-series
                case 'C': // x-series + GSM
                case 'D': // x-series + GSM + PLC
                    return adapter.TYPE_X_SERIES;
            }
            break;
        case adapter.MODEL_P30:
            if (type.endsWith('-DE')) {
                // KEBA says there's only one ID: KC-P30-EC220112-000-DE
                sendWallboxWarning(
                    adapter,
                    'Keba KeContact P30 Deutschland-Edition detected. Regulation may be inaccurate.',
                );
                return adapter.TYPE_D_EDITION;
            }
        // fall through
        case adapter.MODEL_BMW:
            switch (type.slice(13, 14)) {
                case '0':
                    return adapter.TYPE_E_SERIES;
                case '1':
                    sendWallboxWarning(adapter, 'KeContact P30 b-series will not be supported!');
                    return adapter.TYPE_B_SERIES;
                case '2':
                    return adapter.TYPE_C_SERIES;
                case '3':
                    sendWallboxWarning(adapter, 'KeContact P30 a-series will not be supported!');
                    return adapter.TYPE_A_SERIES;
                case 'B': // x-series WLAN
                case 'C': // x-series WLAN + 3G
                case 'E': // x-series WLAN + 4G
                case 'G': // x-series 3G
                case 'H': // x-series 4G
                case 'U': // KC-P30-EC2204U2-M0R-CC (Company Car Wall Box MID     - GREEN EDITION),
                    //       KC-P30-EC2204U2-E00-PV (Photovoltaic Wallbox Cable   - PV-Edition),
                    //       KC-P30-ES2400U2-E00-PV (Photovoltaic WallBox Shutter - PV-Edition)
                    return adapter.TYPE_X_SERIES;
            }
            break;
        default:
    }
    if (!adapter.wallboxUnknownSent) {
        sendSentryMessage(adapter, `unknown wallbox type ${type}`);
        adapter.wallboxUnknownSent = true;
    }
    return 0;
}

/**
 * Regular expression matching the firmware sections of the Keba download page
 * for the detected wallbox model and series.
 *
 * @param {object} adapter adapter instance
 * @returns {RegExp|null|number} pattern to search the page, null if no check is possible, 0 if the product is unknown
 */
function getFirmwareRegEx(adapter) {
    switch (getWallboxModel(adapter)) {
        case -1:
            return 0;
        case adapter.MODEL_P30:
            switch (getWallboxType(adapter)) {
                case adapter.TYPE_C_SERIES:
                case adapter.TYPE_D_EDITION:
                    return adapter.regexP30cSeries;
                case adapter.TYPE_X_SERIES:
                    return adapter.regexP30xSeries;
                default:
                    return null;
            }
        case adapter.MODEL_P20: // as mail of Keba on 06th august 2021 there will be no forther firmware updates
        case adapter.MODEL_BMW:
        default:
            return null;
    }
}

/**
 * Evaluate the downloaded Keba download page and publish the newest firmware
 * version found as available update.
 *
 * @param {object} adapter adapter instance
 * @param {number} statusCode HTTP status code of the response
 * @param {string} body HTML body of the response
 * @returns {boolean|void} false if no section was found
 */
function processFirmwarePage(adapter, statusCode, body) {
    const prefix = 'Keba firmware check: ';
    if (statusCode != 200) {
        adapter.log.warn(`Firmware page could not be loaded (${statusCode})`);
    } else if (body) {
        const regexPattern = getFirmwareRegEx(adapter);
        if (!(regexPattern instanceof RegExp)) {
            return;
        }
        regexPattern.lastIndex = 0;
        let match;
        let found = false;
        let firmwareVersion = null;
        while ((match = regexPattern.exec(body)) !== null) {
            found = true;
            const element = match[1];
            adapter.log.debug(`${prefix}section found, examing ${element} ...`);
            if (element == null || element.length == 0) {
                adapter.log.warn(`${prefix}empty section found`);
            } else {
                adapter.regexFirmware.lastIndex = 0;
                const versionMatch = adapter.regexFirmware.exec(element);
                if (versionMatch) {
                    if (versionMatch[1].length > 0) {
                        adapter.log.debug(`${prefix}found firmware ${versionMatch[1]}`);
                        if (firmwareVersion == null || firmwareVersion < versionMatch[1]) {
                            firmwareVersion = versionMatch[1];
                        }
                    } else {
                        adapter.log.warn(`${prefix}empty firmware found in ${element}`);
                    }
                } else {
                    adapter.log.warn(`${prefix}no firmware found in ${element}`);
                }
            }
        }
        if (found == false) {
            adapter.log.warn(`${prefix}no section found`);
            adapter.log.debug(body);
            return false;
        }
        adapter.setStateAck(adapter.stateFirmwareAvailable, firmwareVersion);
        const lastFirmwareNotified = adapter.getStateInternal(adapter.stateFirmwareNotification);
        if (lastFirmwareNotified !== firmwareVersion) {
            if (lastFirmwareNotified && lastFirmwareNotified != '') {
                const text = I18n.translate('newFirmware', firmwareVersion);
                adapter.registerNotification('kecontact', 'update', `${text}`);
            }
            adapter.setStateAck(adapter.stateFirmwareNotification, firmwareVersion);
        }
        if (getWallboxType(adapter) !== adapter.TYPE_X_SERIES) {
            let currFirmware = adapter.getStateInternal(adapter.stateFirmware);
            adapter.regexCurrFirmware.lastIndex = 0;
            const currFirmwareList = adapter.regexCurrFirmware.exec(currFirmware);
            if (currFirmwareList) {
                currFirmware = `${currFirmwareList[1]}`;
            } else {
                adapter.log.error(`${prefix}current firmare unknown: ${currFirmware}`);
                currFirmware = 'unknown';
            }

            // Update check only for c-/e-Series, x-Series texts not comaptible
            if (firmwareVersion != null && firmwareVersion == currFirmware) {
                adapter.log.info(`${prefix}latest firmware installed`);
            } else {
                adapter.log.warn(
                    `${prefix}current firmware ${currFirmware}, <a href="${adapter.firmwareUrl}">new firmware ${firmwareVersion} available</a>`,
                );
            }
        }
    } else {
        adapter.log.warn(`${prefix}empty page, status code ${statusCode}`);
    }
    return true;
}

/**
 * Check the Keba download page for a newer firmware of a P30 wallbox.
 *
 * @param {object} adapter adapter instance
 * @returns {Promise<void>} resolves when the check is done
 */
async function checkFirmware(adapter) {
    if (getWallboxModel(adapter) == adapter.MODEL_P30) {
        try {
            const response = await axios.get(adapter.firmwareUrl);
            processFirmwarePage(adapter, response.status, response.data);
        } catch (e) {
            adapter.log.warn(`Error requesting firmware url ${adapter.firmwareUrl}e: ${e}`);
        }
    }
    return;
}

module.exports = {
    checkFirmware,
    getFirmwareRegEx,
    getWallboxModel,
    getWallboxType,
    processFirmwarePage,
    sendSentryMessage,
    sendWallboxWarning,
};
