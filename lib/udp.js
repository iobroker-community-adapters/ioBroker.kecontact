'use strict';

/**
 * UDP transport to and from the wallbox: socket setup, the throttled send
 * queue, the report requests and the forwarding of wallbox messages between
 * several adapter instances.
 *
 * Extracted from main.js. The functions take the adapter instance as first
 * parameter. The Kecontact class keeps thin wrapper methods with the original
 * names and delegates to this module.
 */

const dgram = require('node:dgram');

/**
 * Create a UDP socket listening on the given port and log its lifecycle.
 *
 * @param {object} adapter adapter instance
 * @param {{ port: number, bindAddress?: string, multicastLoopback?: boolean, onMessage: (message: Buffer, remote: import('node:dgram').RemoteInfo) => void, errorLabel: string, listeningLabel: string, isStillActive: () => boolean, onClose?: () => void }} options socket configuration
 * @returns {import('dgram').Socket} the created UDP socket
 */
function createRxSocket(
    adapter,
    {
        port,
        bindAddress = undefined,
        multicastLoopback = false,
        onMessage,
        errorLabel,
        listeningLabel,
        isStillActive,
        onClose,
    },
) {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', err => {
        if (isStillActive()) {
            adapter.log.error(`RxSocket${errorLabel} error: ${err.message}\n${err.stack}`);
            try {
                socket.close();
            } catch {
                // socket already closed (e.g. bind failed) - nothing to do
            }
            if (onClose) {
                onClose();
            }
        }
    });
    socket.on('listening', () => {
        if (isStillActive()) {
            socket.setBroadcast(true);
            if (multicastLoopback) {
                socket.setMulticastLoopback(true);
            }
            try {
                const address = socket.address();
                adapter.log.debug(`UDP ${listeningLabel}server listening on ${address.address}:${address.port}`);
            } catch (e) {
                adapter.log.debug(`UDP ${listeningLabel}server listening address unavailable: ${e}`);
            }
        }
    });
    socket.on('message', onMessage);
    if (bindAddress) {
        socket.bind(port, bindAddress);
    } else {
        socket.bind(port);
    }
    return socket;
}

/**
 * Create the sending socket and the two receiving sockets (reports and broadcast).
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function setupUdpCommunication(adapter) {
    adapter.txSocket = dgram.createSocket('udp4');

    adapter.rxSocketReports = createRxSocket(adapter, {
        port: adapter.DEFAULT_UDP_PORT,
        bindAddress: '0.0.0.0',
        onMessage: (message, remote) => handleWallboxMessage(adapter, message, remote),
        errorLabel: 'Reports',
        listeningLabel: '',
        isStillActive: () => adapter.rxSocketReports !== null,
        onClose: () => {
            adapter.rxSocketReports = null;
        },
    });

    adapter.rxSocketBroadcast = createRxSocket(adapter, {
        port: adapter.BROADCAST_UDP_PORT,
        multicastLoopback: true,
        onMessage: (message, remote) => handleWallboxBroadcast(adapter, message, remote),
        errorLabel: 'Broadcast',
        listeningLabel: 'broadcast ',
        isStillActive: () => adapter.rxSocketBroadcast !== null,
        onClose: () => {
            adapter.rxSocketBroadcast = null;
        },
    });
}

/**
 * Whether a received datagram comes from the wallbox of this adapter instance.
 *
 * @param {object} adapter adapter instance
 * @param {{ address: string }} remote sender of the datagram
 * @returns {boolean} true if the sender is the wallbox of this instance
 */
function isMessageFromWallboxOfThisInstance(adapter, remote) {
    return adapter.hostAddresses.has(remote.address);
}

/**
 * Forward a wallbox message to the other adapter instances via the messagebox.
 *
 * @param {object} adapter adapter instance
 * @param {Buffer|string} message received datagram
 * @param {{ address: string }} remote sender of the datagram
 * @returns {void}
 */
function sendMessageToOtherInstances(adapter, message, remote) {
    const payload = {
        sourceAddress: remote.address,
        message: message.toString().trim(),
    };
    try {
        adapter.sendTo(adapter.name, 'wallboxMessage', payload);
    } catch (err) {
        adapter.log.error(`Could not forward wallbox message from ${remote.address}: ${err.message}`);
    }
}

/**
 * Handle an incoming message from the wallbox.
 *
 * @param {object} adapter adapter instance
 * @param {Buffer|string} message received datagram
 * @param {{ address: string, port: number }} remote sender of the datagram
 * @returns {void}
 */
function handleWallboxMessage(adapter, message, remote) {
    adapter.log.debug(`UDP datagram from ${remote.address}:${remote.port}: "${message}"`);
    if (isMessageFromWallboxOfThisInstance(adapter, remote)) {
        // handle only message from wallbox linked to this instance, ignore other wallboxes sending broadcasts
        // Mark that connection is established by incomming data
        adapter.handleMessage(message, 'received');
    } else {
        sendMessageToOtherInstances(adapter, message, remote);
    }
}

/**
 * Handle an incoming broadcast message from the wallbox.
 *
 * @param {object} adapter adapter instance
 * @param {Buffer|string} message received datagram
 * @param {{ address: string, port: number }} remote sender of the datagram
 * @returns {void}
 */
function handleWallboxBroadcast(adapter, message, remote) {
    adapter.log.debug(`UDP broadcast datagram from ${remote.address}:${remote.port}: "${message}"`);
    if (isMessageFromWallboxOfThisInstance(adapter, remote)) {
        // handle only message from wallbox linked to this instance, ignore other wallboxes sending broadcasts
        adapter.handleMessage(message, 'broadcast');
    }
}

/**
 * Queue a datagram for sending to the wallbox (one datagram every 300 ms).
 *
 * @param {object} adapter adapter instance
 * @param {string} message datagram to send
 * @param {boolean} [highPriority] put the datagram at the front of the queue
 * @returns {void}
 */
function sendUdpDatagram(adapter, message, highPriority) {
    if (highPriority) {
        adapter.sendQueue.unshift(message);
    } else {
        adapter.sendQueue.push(message);
    }
    if (!adapter.sendDelayTimer) {
        sendNextQueueDatagram(adapter);
        adapter.sendDelayTimer = adapter.setInterval(() => sendNextQueueDatagram(adapter), 300);
    }
}

/**
 * Send the next queued datagram and stop the interval when the queue is empty.
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function sendNextQueueDatagram(adapter) {
    if (adapter.sendQueue.length === 0) {
        if (adapter.sendDelayTimer) {
            adapter.clearInterval(adapter.sendDelayTimer);
            adapter.sendDelayTimer = undefined;
        }
        return;
    }
    const message = adapter.sendQueue.shift();
    if (adapter.txSocket) {
        try {
            adapter.txSocket.send(message, 0, message.length, adapter.DEFAULT_UDP_PORT, adapter.config.host, err => {
                // 2nd parameter 'bytes' not needed, therefore only 'err' coded
                if (err) {
                    adapter.log.warn(`UDP send error for ${adapter.config.host}:${adapter.DEFAULT_UDP_PORT}: ${err}`);
                    return;
                }
                adapter.log.debug(`Sent "${message}" to ${adapter.config.host}:${adapter.DEFAULT_UDP_PORT}`);
            });
        } catch (e) {
            if (adapter.log) {
                adapter.log.error(`Error sending message "${message}": ${e}`);
            }
        }
    }
}

/**
 * Request all reports that are needed for the automatic regulation.
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function requestReports(adapter) {
    requestDeviceDataReport(adapter);
    requestChargingDataReport(adapter);
}

/**
 * Requests data report with ID 1 from charging station (containing permanent values from charging station)
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function requestDeviceDataReport(adapter) {
    const newDate = new Date();
    if (
        adapter.lastDeviceData == null ||
        newDate.getTime() - adapter.lastDeviceData.getTime() >= adapter.intervalDeviceDataUpdate
    ) {
        sendUdpDatagram(adapter, 'report 1');
        adapter.loadChargingSessionsFromWallbox();
        adapter.lastDeviceData = newDate;
    }
}

/**
 * Requests data report with ID 2 from charging station (containing general data of charging session)
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function requestCurrentChargingSessionDataReport(adapter) {
    sendUdpDatagram(adapter, 'report 2');
}

/**
 * Requests data report with ID 3 from charging station (containing voltage, amperage and power of charging session)
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function requestCurrentChargingValuesDataReport(adapter) {
    sendUdpDatagram(adapter, 'report 3');
}

/**
 * Requests data report with ID 100 from charging station (containing data from last charging session)
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function requestLastChargingSessionDataReport(adapter) {
    sendUdpDatagram(adapter, 'report 100');
}

/**
 * Requests all three data reports from charging station
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function requestChargingDataReport(adapter) {
    requestCurrentChargingSessionDataReport(adapter);
    requestCurrentChargingValuesDataReport(adapter);
    requestLastChargingSessionDataReport(adapter);
}

/**
 * Request the stored charging sessions (report 101 to 130) if configured.
 *
 * @param {object} adapter adapter instance
 * @returns {void}
 */
function loadChargingSessionsFromWallbox(adapter) {
    if (adapter.loadChargingSessions) {
        for (let i = 101; i <= 130; i++) {
            sendUdpDatagram(adapter, `report ${i}`);
        }
    }
}

module.exports = {
    createRxSocket,
    handleWallboxBroadcast,
    handleWallboxMessage,
    isMessageFromWallboxOfThisInstance,
    loadChargingSessionsFromWallbox,
    requestChargingDataReport,
    requestCurrentChargingSessionDataReport,
    requestCurrentChargingValuesDataReport,
    requestDeviceDataReport,
    requestLastChargingSessionDataReport,
    requestReports,
    sendMessageToOtherInstances,
    sendNextQueueDatagram,
    sendUdpDatagram,
    setupUdpCommunication,
};
