import test from 'node:test';
import assert from 'node:assert';
import { CRM_PLANS, CRM_AI_PACKS, CRM_TRIAL, getCrmProduct } from './crmCatalog.js';
import { LUMI_CREDIT_ACTIONS, LUMI_PLANS } from './lumiCatalog.js';
import { CREDIT_UNIT_VND } from './aiPricing.js';

test('CRM Catalog Plans & Packs structure', () => {
    const monthly = CRM_PLANS.crm_monthly;
    assert.ok(monthly);
    assert.strictEqual(monthly.id, 'crm_monthly');
    assert.strictEqual(monthly.priceVnd, 100000);
    assert.strictEqual(monthly.priceCredits, 10000);
    assert.strictEqual(monthly.includedAiLimit, 2000);
    assert.strictEqual(monthly.billingUnit, 'credit');

    assert.strictEqual(CRM_TRIAL.id, 'crm_trial');
    assert.strictEqual(CRM_TRIAL.durationDays, 60);
    assert.strictEqual(CRM_TRIAL.includedAiLimit, 1000);
    assert.strictEqual(CRM_TRIAL.billingUnit, 'credit');
    assert.strictEqual(CRM_TRIAL.deviceLimit, 1);

    const pack100 = CRM_AI_PACKS.crm_ai_pack_100;
    assert.ok(pack100);
    assert.strictEqual(pack100.priceVnd, 50000);
    assert.strictEqual(pack100.priceCredits, 5000);
    assert.strictEqual(pack100.extraAiLimit, 5000);

    const pack500 = CRM_AI_PACKS.crm_ai_pack_500;
    assert.strictEqual(pack500.priceCredits, 20000);
    assert.strictEqual(pack500.extraAiLimit, 22000);

    const pack1000 = CRM_AI_PACKS.crm_ai_pack_1000;
    assert.strictEqual(pack1000.priceCredits, 35000);
    assert.strictEqual(pack1000.extraAiLimit, 40000);

    assert.deepStrictEqual(getCrmProduct('crm_monthly'), monthly);
    assert.deepStrictEqual(getCrmProduct('crm_ai_pack_100'), pack100);
    assert.strictEqual(getCrmProduct('non_existent'), null);
});

test('every product costs the same in VND and in wallet credits (1 credit = 10đ)', () => {
    assert.strictEqual(CREDIT_UNIT_VND, 10);
    const products = [CRM_PLANS, CRM_AI_PACKS, LUMI_PLANS, LUMI_CREDIT_ACTIONS].flatMap((group) => Object.values(group));
    for (const { id, priceVnd, priceCredits } of products) {
        assert.strictEqual(priceCredits * CREDIT_UNIT_VND, priceVnd, id);
    }
});
