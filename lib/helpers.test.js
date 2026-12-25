'use strict';

const { expect } = require('chai');
const { describe, it } = require('mocha');
const helpers = require('./helpers');

describe('lib/helpers', () => {
    describe('isForeignStateSpecified', () => {
        it('accepts a non-empty state id', () => {
            expect(helpers.isForeignStateSpecified('javascript.0.foo')).to.be.true;
        });

        it('rejects empty, null, undefined and non-string values', () => {
            expect(helpers.isForeignStateSpecified('')).to.be.false;
            expect(helpers.isForeignStateSpecified(null)).to.be.false;
            expect(helpers.isForeignStateSpecified(undefined)).to.be.false;
            expect(helpers.isForeignStateSpecified(42)).to.be.false;
            expect(helpers.isForeignStateSpecified({})).to.be.false;
        });

        it('rejects the stringified empty object', () => {
            expect(helpers.isForeignStateSpecified('[object Object]')).to.be.false;
        });
    });

    describe('toNumber', () => {
        it('returns numbers unchanged', () => {
            expect(helpers.toNumber(42)).to.equal(42);
        });

        it('parses numeric strings', () => {
            expect(helpers.toNumber('3.5')).to.equal(3.5);
        });

        it('returns 0 for falsy and non-numeric input', () => {
            expect(helpers.toNumber(0)).to.equal(0);
            expect(helpers.toNumber('')).to.equal(0);
            expect(helpers.toNumber(null)).to.equal(0);
            expect(helpers.toNumber(undefined)).to.equal(0);
            expect(helpers.toNumber('abc')).to.equal(0);
        });
    });

    describe('toBoolean', () => {
        it('returns booleans unchanged', () => {
            expect(helpers.toBoolean(true)).to.be.true;
            expect(helpers.toBoolean(false)).to.be.false;
        });

        it('treats only the number 1 as true', () => {
            expect(helpers.toBoolean(1)).to.be.true;
            expect(helpers.toBoolean(0)).to.be.false;
            expect(helpers.toBoolean('true')).to.be.false;
        });
    });

    describe('roundAmperage', () => {
        it('rounds commercially to the delta', () => {
            expect(helpers.roundAmperage(1234, 500)).to.equal(1000);
            expect(helpers.roundAmperage(1300, 500)).to.equal(1500);
        });

        it('rounds down when forceRoundOff is set', () => {
            expect(helpers.roundAmperage(1300, 500, true)).to.equal(1000);
        });
    });

    describe('powerToAmperage', () => {
        it('converts power to amperage in mA', () => {
            expect(helpers.powerToAmperage(2300, 1, 230, 0, 500)).to.equal(10000);
            expect(helpers.powerToAmperage(6900, 3, 230, 0, 500)).to.equal(10000);
        });

        it('subtracts a negative addPower as reserved power', () => {
            expect(helpers.powerToAmperage(2300, 1, 230, -230, 500)).to.equal(9000);
        });

        it('ignores a positive addPower', () => {
            expect(helpers.powerToAmperage(2300, 1, 230, 230, 500)).to.equal(10000);
        });

        it('rounds down when forceRoundOff is set', () => {
            expect(helpers.powerToAmperage(2300, 1, 230, -100, 500, true)).to.equal(9500);
        });
    });

    describe('isWithinMinTime', () => {
        const now = new Date('2026-01-01T12:00:00Z');

        it('is true inside the minimum time window', () => {
            expect(helpers.isWithinMinTime(now, new Date(now.getTime() - 30_000), 60)).to.be.true;
        });

        it('is false at or after the minimum time', () => {
            expect(helpers.isWithinMinTime(now, new Date(now.getTime() - 60_000), 60)).to.be.false;
            expect(helpers.isWithinMinTime(now, new Date(now.getTime() - 61_000), 60)).to.be.false;
        });

        it('is false for non-positive minimum times and missing timestamps', () => {
            expect(helpers.isWithinMinTime(now, new Date(), 0)).to.be.false;
            expect(helpers.isWithinMinTime(now, null, 60)).to.be.false;
            expect(helpers.isWithinMinTime(now, undefined, 60)).to.be.false;
        });
    });

    describe('clampPhaseCount', () => {
        it('clamps to the range 1..3', () => {
            expect(helpers.clampPhaseCount(0)).to.equal(1);
            expect(helpers.clampPhaseCount(-2)).to.equal(1);
            expect(helpers.clampPhaseCount(1)).to.equal(1);
            expect(helpers.clampPhaseCount(2)).to.equal(2);
            expect(helpers.clampPhaseCount(3)).to.equal(3);
            expect(helpers.clampPhaseCount(4)).to.equal(3);
        });
    });

    describe('isUnusableHostAddress', () => {
        it('rejects unspecified and loopback addresses', () => {
            expect(helpers.isUnusableHostAddress('0.0.0.0')).to.be.true;
            expect(helpers.isUnusableHostAddress('127.0.0.1')).to.be.true;
        });

        it('accepts regular IPv4 addresses', () => {
            expect(helpers.isUnusableHostAddress('192.168.1.10')).to.be.false;
        });
    });

    describe('describeMaxGridPowerValue', () => {
        it('describes 0 as the config value or no limitation', () => {
            expect(helpers.describeMaxGridPowerValue(0, 5000)).to.equal('5000 W (from config)');
            expect(helpers.describeMaxGridPowerValue(0, 0)).to.equal('no limitation');
        });

        it('describes explicit values in watts', () => {
            expect(helpers.describeMaxGridPowerValue(3000, 5000)).to.equal('3000 W');
        });
    });

    describe('getSessionStateDefinitions', () => {
        it('defines 15 states per charging session', () => {
            expect(helpers.getSessionStateDefinitions()).to.have.lengthOf(15);
        });

        it('keeps the udpKey and multiplier of the energy states', () => {
            const definitions = helpers.getSessionStateDefinitions();
            const ePres = definitions.find(definition => definition.suffix === 'ePres');
            expect(ePres.native).to.deep.equal({ udpKey: 'E pres', udpMultiplier: 0.1 });
            const json = definitions.find(definition => definition.suffix === 'json');
            expect(json.native).to.deep.equal({ udpKey: 'json' });
        });

        it('returns fresh objects on every call', () => {
            const first = helpers.getSessionStateDefinitions();
            first[0].common.name = 'mutated';
            expect(helpers.getSessionStateDefinitions()[0].common.name).to.not.equal('mutated');
        });
    });
});
