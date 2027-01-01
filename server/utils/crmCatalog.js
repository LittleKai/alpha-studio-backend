/**
 * CRM Catalog Configuration
 * Defines plans and AI Credit top-up packs (1 Credit = 10 VNĐ, billed per token).
 */

export const CRM_PLANS = {
    crm_monthly: {
        id: 'crm_monthly',
        name: 'Gói Alpha CRM Hàng Tháng',
        priceVnd: 100000,
        priceCredits: 10000,
        includedAiLimit: 2000, // 2.000 AI Credits tặng kèm mỗi chu kỳ (trừ theo token)
        billingUnit: 'credit',
        deviceLimit: 1,
        durationDays: 30
    }
};

export const CRM_TRIAL = {
    id: 'crm_trial',
    name: 'Dùng thử Alpha CRM',
    includedAiLimit: 1000, // 1.000 AI Credits dùng thử (trừ theo token)
    billingUnit: 'credit',
    deviceLimit: 1,
    durationDays: 60
};

export const CRM_AI_PACKS = {
    crm_ai_pack_100: {
        id: 'crm_ai_pack_100',
        name: 'Gói AI Credit 5.000',
        priceVnd: 50000,
        priceCredits: 5000,
        extraAiLimit: 5000 // 5.000 AI Credits vĩnh viễn khi gói chính còn hạn
    },
    crm_ai_pack_500: {
        id: 'crm_ai_pack_500',
        name: 'Gói AI Credit 22.000',
        priceVnd: 200000,
        priceCredits: 20000,
        extraAiLimit: 22000 // 22.000 AI Credits (+10% bonus)
    },
    crm_ai_pack_1000: {
        id: 'crm_ai_pack_1000',
        name: 'Gói AI Credit 40.000',
        priceVnd: 350000,
        priceCredits: 35000,
        extraAiLimit: 40000 // 40.000 AI Credits (+14% bonus)
    }
};

/**
 * Helper to check if a product ID exists in the catalog
 */
export const getCrmProduct = (productId) => {
    return CRM_PLANS[productId] || CRM_AI_PACKS[productId] || null;
};
