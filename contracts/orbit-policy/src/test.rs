use super::*;
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{token, Address, Env};

const XLM: i128 = 10_000_000;

struct Setup {
    env: Env,
    client: OrbitPolicyClient<'static>,
    token_client: token::Client<'static>,
    owner: Address,
    merchant: Address,
    stranger: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_800_000_000);

    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let merchant = Address::generate(&env);
    let stranger = Address::generate(&env);

    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    let token_client = token::Client::new(&env, &sac.address());
    let token_admin = token::StellarAssetClient::new(&env, &sac.address());

    let contract_id = env.register(OrbitPolicy, ());
    let client = OrbitPolicyClient::new(&env, &contract_id);
    client.initialize(&owner, &agent, &sac.address(), &(10 * XLM), &(2 * XLM));
    token_admin.mint(&contract_id, &(100 * XLM));
    client.set_allowlist(&merchant, &true);

    Setup {
        env,
        client,
        token_client,
        owner,
        merchant,
        stranger,
    }
}

#[test]
fn pays_allowlisted_merchant_within_policy() {
    let s = setup();
    s.client.pay(&s.merchant, &XLM);
    assert_eq!(s.token_client.balance(&s.merchant), XLM);
    assert_eq!(s.client.spent_today(), XLM);
    assert_eq!(s.client.balance(), 99 * XLM);
}

#[test]
fn rejects_non_allowlisted_merchant() {
    let s = setup();
    let res = s.client.try_pay(&s.stranger, &XLM);
    assert_eq!(res, Err(Ok(Error::MerchantNotAllowlisted)));
    assert_eq!(s.token_client.balance(&s.stranger), 0);
}

#[test]
fn rejects_over_per_payment_cap() {
    let s = setup();
    let res = s.client.try_pay(&s.merchant, &(2 * XLM + 1));
    assert_eq!(res, Err(Ok(Error::OverPerPaymentCap)));
}

#[test]
fn enforces_daily_budget_and_resets_next_day() {
    let s = setup();
    for _ in 0..5 {
        s.client.pay(&s.merchant, &(2 * XLM));
    }
    assert_eq!(s.client.spent_today(), 10 * XLM);
    let res = s.client.try_pay(&s.merchant, &1);
    assert_eq!(res, Err(Ok(Error::OverDailyBudget)));

    // Next UTC day: budget window resets.
    s.env
        .ledger()
        .set_timestamp(1_800_000_000 + DAY_SECONDS);
    assert_eq!(s.client.spent_today(), 0);
    s.client.pay(&s.merchant, &(2 * XLM));
    assert_eq!(s.client.spent_today(), 2 * XLM);
}

#[test]
fn kill_switch_blocks_and_unblocks() {
    let s = setup();
    s.client.set_paused(&true);
    let res = s.client.try_pay(&s.merchant, &XLM);
    assert_eq!(res, Err(Ok(Error::Paused)));
    s.client.set_paused(&false);
    s.client.pay(&s.merchant, &XLM);
    assert_eq!(s.token_client.balance(&s.merchant), XLM);
}

#[test]
fn allowlist_removal_takes_effect() {
    let s = setup();
    s.client.set_allowlist(&s.merchant, &false);
    assert!(!s.client.is_allowlisted(&s.merchant));
    let res = s.client.try_pay(&s.merchant, &XLM);
    assert_eq!(res, Err(Ok(Error::MerchantNotAllowlisted)));
}

#[test]
fn rejects_zero_and_negative_amounts() {
    let s = setup();
    assert_eq!(
        s.client.try_pay(&s.merchant, &0),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        s.client.try_pay(&s.merchant, &-5),
        Err(Ok(Error::InvalidAmount))
    );
}

#[test]
fn cannot_reinitialize() {
    let s = setup();
    let res = s
        .client
        .try_initialize(&s.owner, &s.owner, &s.owner, &XLM, &XLM);
    assert_eq!(res, Err(Ok(Error::AlreadyInitialized)));
}

#[test]
fn owner_can_tighten_limits() {
    let s = setup();
    s.client.set_limits(&(3 * XLM), &XLM);
    let res = s.client.try_pay(&s.merchant, &(2 * XLM));
    assert_eq!(res, Err(Ok(Error::OverPerPaymentCap)));
    s.client.pay(&s.merchant, &XLM);
    assert_eq!(s.client.get_policy().daily_budget, 3 * XLM);
}
