'use strict';

/**
 * Energy and battery storage calculations: available surplus, grid power,
 * amperage limitation, battery storage strategies and the §14a EnWG limit.
 *
 * Extracted from main.js. The functions take the adapter instance as first
 * parameter. The Kecontact class keeps thin wrapper methods with the original
 * names and delegates to this module.
 */

/**
 * Get the configured battery storage strategy, the state overrides the config.
 *
 * @param {object} adapter adapter instance
 * @returns {number} strategy: 1 = prio vehicle, 2 = prio battery, 3 = min charging, 4 = full charging
 */
function getBatteryStorageStrategy(adapter) {
    const strategy = adapter.getStateDefault0(adapter.stateBatteryStrategy);
    if (strategy > 0) {
        return strategy;
    }
    return adapter.batteryStrategy;
}

/**
 * Return whether battery is not to be used and vehicle is priorized
 *
 * @param {object} adapter adapter instance
 * @returns {boolean} true if this mode is activated
 */
function isNotUsingBatteryWithPrioOnVehicle(adapter) {
    return getBatteryStorageStrategy(adapter) == 1;
}

/**
 * Return whether battery is not to be used and battery is priorized before vehicle
 *
 * @param {object} adapter adapter instance
 * @returns {boolean} true if this mode is activated
 */
function isNotUsingBatteryWithPrioOnBattery(adapter) {
    return getBatteryStorageStrategy(adapter) == 2;
}

/**
 * Return whether battery is used for minimum charging of the vehicle
 *
 * @param {object} adapter adapter instance
 * @returns {boolean} true if this mode is activated
 */
function isUsingBatteryForMinimumChargingOfVehicle(adapter) {
    return getBatteryStorageStrategy(adapter) == 3;
}

/**
 * Return whether battery is used for full charging of the vehicle
 *
 * @param {object} adapter adapter instance
 * @returns {boolean} true if this mode is activated
 */
function isUsingBatteryForFullChargingOfVehicle(adapter) {
    return getBatteryStorageStrategy(adapter) == 4;
}

/**
 * Get minimum SoC of battery storage above which it may be used for charging vehicle
 *
 * @param {object} adapter adapter instance
 * @returns {number} SoC in percent
 */
function getMinimumBatteryStorageSocForCharging(adapter) {
    const dynamicValue = adapter.getStateDefault0(adapter.stateMinimumSoCOfBatteryStorage);
    const fixValue = adapter.config.batteryMinSoC;
    let value;
    if (dynamicValue > 0 && dynamicValue >= fixValue) {
        value = dynamicValue;
    } else {
        value = fixValue;
    }
    if (value > 0 && value <= 100) {
        return value;
    }
    return 0;
}

/**
 * Get power that battery can deliver at maximum
 *
 * @param {object} adapter adapter instance
 * @returns {number} power in watts with which battery can be discharged
 */
function getBatteryDischargePower(adapter) {
    return adapter.config.batteryPower;
}

/**
 * Get power with which battery can be charged at maximum
 *
 * @param {object} adapter adapter instance
 * @returns {number} power in watts with which battery can be charged
 */
function getBatteryChargePower(adapter) {
    if (adapter.config.batteryChargePower > 0) {
        return adapter.config.batteryChargePower;
    }
    return adapter.config.batteryPower;
}

/**
 * Get delta to add to available power to ignore battery power (fullPowerRequested === false) or to work with surplus plus power
 * of battery storage.
 *
 * @param {object} adapter adapter instance
 * @param {boolean} [isFullPowerRequested] if checked then maximum available power of battery storage will be returned
 * @returns {number} delta to be added to surplus for available power for charging vehicle.
 */
function getBatteryStoragePower(adapter, isFullPowerRequested) {
    // Beispiel: Surplus = 2000W
    // Batterie entladen mit 1000W
    // Max. Leistung Batterie: 2500W
    const batteryPower =
        adapter.getStateDefault0(adapter.config.stateBatteryCharging) -
        adapter.getStateDefault0(adapter.config.stateBatteryDischarging);
    if (isNotUsingBatteryWithPrioOnBattery(adapter)) {
        if (adapter.getStateDefault0(adapter.config.stateBatterySoC) >= adapter.config.batteryLimitSoC) {
            // At or above the limit, charging power of the battery must not be counted as surplus.
            return batteryPower > 0 ? 0 : batteryPower;
        }
        return batteryPower - getBatteryChargePower(adapter);
    }
    if (
        isNotUsingBatteryWithPrioOnVehicle(adapter) ||
        (isUsingBatteryForMinimumChargingOfVehicle(adapter) && isFullPowerRequested === false)
    ) {
        return batteryPower;
    }
    if (
        isUsingBatteryForFullChargingOfVehicle(adapter) ||
        (isUsingBatteryForMinimumChargingOfVehicle(adapter) && isFullPowerRequested === true)
    ) {
        const maxBatteryPower =
            adapter.getStateDefault0(adapter.config.stateBatterySoC) > getMinimumBatteryStorageSocForCharging(adapter)
                ? getBatteryDischargePower(adapter)
                : 0;
        return maxBatteryPower + batteryPower;
    }
    return 0;
}

/**
 * The available surplus is calculated and returned not considering the used power for charging. If configured the availabe storage power is added.
 *
 * @param {object} adapter adapter instance
 * @param {boolean} [isFullBatteryStoragePowerRequested] if checked then maximum available power of the battery is added
 * @returns {number} the available surplus without considering the wallbox power currently used for charging or negative value is case of grid consumption.
 */
function getSurplusWithoutWallbox(adapter, isFullBatteryStoragePowerRequested = false) {
    let power =
        adapter.getStateDefault0(adapter.config.stateSurplus) -
        adapter.getStateDefault0(adapter.config.stateRegard) +
        getBatteryStoragePower(adapter, isFullBatteryStoragePowerRequested);
    if (adapter.config.statesIncludeWallbox) {
        power += adapter.getWallboxPowerInWatts();
    }
    return power;
}

/**
 * The available totoal power is calculated base on EnergyMeters without wallbox power.
 *
 * @param {object} adapter adapter instance
 * @returns {number} the available power in watts not including the wallbox power itself.
 */
function getTotalPower(adapter) {
    let result =
        adapter.getStateDefault0(adapter.config.stateEnergyMeter1) +
        adapter.getStateDefault0(adapter.config.stateEnergyMeter2) +
        adapter.getStateDefault0(adapter.config.stateEnergyMeter3);
    if (adapter.wallboxIncluded) {
        result -= adapter.getWallboxPowerInWatts();
    }
    return result;
}

/**
 * Get a max grid power value from settings or state
 *
 * @param {object} adapter adapter instance
 * @returns {number} the maximum grid power allowed in watts
 */
function getMaxGridPower(adapter) {
    if (adapter.maxGridPowerActive !== true) {
        return 0;
    }
    const maxGridPower = adapter.getStateDefault0(adapter.stateMaxGridPower);
    if (maxGridPower == 0) {
        return adapter.config.maxPower;
    }
    return maxGridPower;
}

/**
 * If the maximum power available is defined and max power limitation is active, a reduced value is returned, otherwise no real limit.
 *
 * @param {object} adapter adapter instance
 * @returns {number} the total power available in watts
 */
function getTotalPowerAvailable(adapter) {
    // Wenn keine Leistungsbegrenzung eingestellt ist, dann max. liefern
    const maxGridPower = getMaxGridPower(adapter);
    if (maxGridPower > 0) {
        adapter.lastGridPower = getTotalPower(adapter);
        return maxGridPower - adapter.lastGridPower;
    }
    return 999999; // return default maximum
}

/**
 * Return factor for calculation maxAmperage with values from energy meter
 *
 * @param {object} adapter adapter instance
 * @returns {number} factor for multiplying value to bring them to mA
 */
function getAmperageFactor(adapter) {
    return adapter.config.amperageUnit === 'A' ? 1000 : 1;
}

/**
 * If max amperage limitation is active, a reduced value is returned, otherwise no real limit.
 *
 * @param {object} adapter adapter instance
 * @returns {number} the total current available in mA
 */
function getTotalAmperageAvailable(adapter) {
    // Wenn keine Leistungsbegrenzung eingestelt ist, dann max. liefern
    if (adapter.maxAmperageActive && adapter.config.maxAmperage > 0) {
        if (adapter.getWallboxType() === adapter.TYPE_D_EDITION) {
            adapter.log.warn('Amperage limitation not possible with Keba Deutschland-Edition! Limitation disabled.');
            adapter.maxAmperageActive = false;
        } else {
            const amperageFactor = getAmperageFactor(adapter);
            adapter.lastAmperagePhase1 = adapter.getStateDefault0(adapter.config.stateAmperagePhase1) * amperageFactor;
            adapter.lastAmperagePhase2 = adapter.getStateDefault0(adapter.config.stateAmperagePhase2) * amperageFactor;
            adapter.lastAmperagePhase3 = adapter.getStateDefault0(adapter.config.stateAmperagePhase3) * amperageFactor;
            const amperageWallbox1 = adapter.getStateDefault0(adapter.stateWallboxPhase1);
            const amperageWallbox2 = adapter.getStateDefault0(adapter.stateWallboxPhase2);
            const amperageWallbox3 = adapter.getStateDefault0(adapter.stateWallboxPhase3);
            const amperageAvailable1 = adapter.config.maxAmperage - (adapter.lastAmperagePhase1 - amperageWallbox1);
            const amperageAvailable2 = adapter.config.maxAmperage - (adapter.lastAmperagePhase2 - amperageWallbox2);
            const amperageAvailable3 = adapter.config.maxAmperage - (adapter.lastAmperagePhase3 - amperageWallbox3);
            adapter.log.debug(
                `amperage of mains: ${adapter.lastAmperagePhase1}/${adapter.lastAmperagePhase2}/${
                    adapter.lastAmperagePhase3
                }, amperage of charging station: ${amperageWallbox1}/${amperageWallbox2}/${
                    amperageWallbox3
                } => available: ${amperageAvailable1}/${amperageAvailable2}/${amperageAvailable3}`,
            );
            return adapter.getRoundedAmperage(
                Math.min(amperageAvailable1, amperageAvailable2, amperageAvailable3),
                true,
            );
        }
    }
    return adapter.getRoundedAmperage(adapter.getMaxCurrent(), true); // return default maximum
}

/**
 * Returns whether EnWG limitation is defined in config
 *
 * @param {object} adapter adapter instance
 * @returns {boolean} true, if EnWG limiting is defined oin config
 */
function isEnWGDefined(adapter) {
    return adapter.isForeignStateSpecified(adapter.config.stateEnWG);
}

/**
 * Return, if a possible power limitation according to §14a EnWG was activated by the common carrier
 *
 * @param {object} adapter adapter instance
 * @returns {boolean} true, if EnWG limitation is defined and active
 */
function isEnWGActive(adapter) {
    const stateName = adapter.config.stateEnWG;
    const value = adapter.getStateInternal(stateName);
    if (typeof value == 'boolean') {
        return value;
    } else if (typeof value == 'number') {
        return value > 0;
    }
    adapter.log.error(`unhandled type ${typeof value} for state ${stateName}`);
    return false;
}

/**
 * If the §14a EnWG is active calculate max current
 *
 * @param {object} adapter adapter instance
 * @returns {number} the total current available in mA, -1 if no value defined
 */
function getMaxCurrentEnWG(adapter) {
    if (isEnWGDefined(adapter) && isEnWGActive(adapter)) {
        if (adapter.config.dynamicEnWG === true) {
            const allowedPower = (3 * adapter.voltage * adapter.maxCurrentEnWG) / 1000;
            return adapter.getAmperage(allowedPower + getSurplusWithoutWallbox(adapter), adapter.get1p3pPhases(), true);
        }
        return adapter.maxCurrentEnWG;
    }
    return -1; // no value defined
}

module.exports = {
    getAmperageFactor,
    getBatteryChargePower,
    getBatteryDischargePower,
    getBatteryStoragePower,
    getBatteryStorageStrategy,
    getMaxCurrentEnWG,
    getMaxGridPower,
    getMinimumBatteryStorageSocForCharging,
    getSurplusWithoutWallbox,
    getTotalAmperageAvailable,
    getTotalPower,
    getTotalPowerAvailable,
    isEnWGActive,
    isEnWGDefined,
    isNotUsingBatteryWithPrioOnBattery,
    isNotUsingBatteryWithPrioOnVehicle,
    isUsingBatteryForFullChargingOfVehicle,
    isUsingBatteryForMinimumChargingOfVehicle,
};
