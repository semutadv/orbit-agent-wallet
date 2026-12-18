//! Orbit Agent Wallet — spending-policy contract (Soroban).
//!
//! A human owner funds this contract and sets the rules. An AI agent key can
//! only ask the contract to pay: every payment is checked on-chain against
//!   * a kill switch (paused flag, owner-only),
//!   * a merchant allowlist (owner-only),
//!   * a per-payment cap,
//!   * a daily budget (UTC day window, resets automatically).
//! If the agent key leaks, the attacker still cannot pay a non-allowlisted
//! address, exceed the cap, or drain more than one day's budget — and the
//! owner can freeze everything instantly. Every decision emits an event,
//! which is the audit log.
//!
//! Amounts are in the token's smallest unit (for native XLM SAC: stroops,
//! 1 XLM = 10_000_000).

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Env,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Paused = 3,
    MerchantNotAllowlisted = 4,
    OverPerPaymentCap = 5,
    OverDailyBudget = 6,
    InvalidAmount = 7,
    InvalidLimits = 8,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    pub daily_budget: i128,
    pub per_payment_cap: i128,
    pub paused: bool,
    pub spent_today: i128,
    pub spent_day: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Policy,
    Allowlist(Address),
}

const DAY_SECONDS: u64 = 86_400;
// Keep instance storage alive ~30 days past each write (testnet demo scale).
const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND: u32 = 518_400;

fn load_policy(env: &Env) -> Result<Policy, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Policy)
        .ok_or(Error::NotInitialized)
}

fn save_policy(env: &Env, policy: &Policy) {
    env.storage().instance().set(&DataKey::Policy, policy);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
}

fn today(env: &Env) -> u64 {
    env.ledger().timestamp() / DAY_SECONDS
}

#[contract]
pub struct OrbitPolicy;

#[contractimpl]
impl OrbitPolicy {
    /// One-time setup. `token` is the SAC (or SEP-41) token the contract
    /// holds and pays out — native XLM SAC on testnet for the demo.
    pub fn initialize(
        env: Env,
        owner: Address,
        agent: Address,
        token: Address,
        daily_budget: i128,
        per_payment_cap: i128,
    ) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Policy) {
            return Err(Error::AlreadyInitialized);
        }
        if daily_budget <= 0 || per_payment_cap <= 0 || per_payment_cap > daily_budget {
            return Err(Error::InvalidLimits);
        }
        owner.require_auth();
        save_policy(
            &env,
            &Policy {
                owner,
                agent,
                token,
                daily_budget,
                per_payment_cap,
                paused: false,
                spent_today: 0,
                spent_day: today(&env),
            },
        );
        Ok(())
    }

    /// Owner: add/remove a merchant from the allowlist.
    pub fn set_allowlist(env: Env, merchant: Address, allowed: bool) -> Result<(), Error> {
        let policy = load_policy(&env)?;
        policy.owner.require_auth();
        let key = DataKey::Allowlist(merchant.clone());
        if allowed {
            env.storage().persistent().set(&key, &true);
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        } else {
            env.storage().persistent().remove(&key);
        }
        env.events()
            .publish((symbol_short!("allowlist"), merchant), allowed);
        Ok(())
    }

    /// Owner: change the limits. Takes effect immediately.
    pub fn set_limits(env: Env, daily_budget: i128, per_payment_cap: i128) -> Result<(), Error> {
        let mut policy = load_policy(&env)?;
        policy.owner.require_auth();
        if daily_budget <= 0 || per_payment_cap <= 0 || per_payment_cap > daily_budget {
            return Err(Error::InvalidLimits);
        }
        policy.daily_budget = daily_budget;
        policy.per_payment_cap = per_payment_cap;
        save_policy(&env, &policy);
        env.events()
            .publish((symbol_short!("limits"),), (daily_budget, per_payment_cap));
        Ok(())
    }

    /// Owner: kill switch. While paused, every payment is rejected.
    pub fn set_paused(env: Env, paused: bool) -> Result<(), Error> {
        let mut policy = load_policy(&env)?;
        policy.owner.require_auth();
        policy.paused = paused;
        save_policy(&env, &policy);
        env.events().publish((symbol_short!("paused"),), paused);
        Ok(())
    }

    /// Owner: rotate the agent key (e.g. after a suspected leak).
    pub fn set_agent(env: Env, agent: Address) -> Result<(), Error> {
        let mut policy = load_policy(&env)?;
        policy.owner.require_auth();
        policy.agent = agent.clone();
        save_policy(&env, &policy);
        env.events().publish((symbol_short!("agent"),), agent);
        Ok(())
    }

    /// Agent: pay an allowlisted merchant, subject to the policy.
    /// The contract itself is the spender, so the agent key never holds
    /// custody of the funds.
    pub fn pay(env: Env, merchant: Address, amount: i128) -> Result<(), Error> {
        let mut policy = load_policy(&env)?;
        policy.agent.require_auth();

        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if policy.paused {
            env.events()
                .publish((symbol_short!("rejected"), merchant.clone()), (amount, symbol_short!("paused")));
            return Err(Error::Paused);
        }
        if !Self::is_allowlisted(env.clone(), merchant.clone()) {
            env.events().publish(
                (symbol_short!("rejected"), merchant.clone()),
                (amount, symbol_short!("allowlist")),
            );
            return Err(Error::MerchantNotAllowlisted);
        }
        if amount > policy.per_payment_cap {
            env.events()
                .publish((symbol_short!("rejected"), merchant.clone()), (amount, symbol_short!("cap")));
            return Err(Error::OverPerPaymentCap);
        }
        let day = today(&env);
        if day != policy.spent_day {
            policy.spent_day = day;
            policy.spent_today = 0;
        }
        if policy.spent_today + amount > policy.daily_budget {
            env.events().publish(
                (symbol_short!("rejected"), merchant.clone()),
                (amount, symbol_short!("budget")),
            );
            return Err(Error::OverDailyBudget);
        }

        // Effects before interaction: record the spend, then transfer.
        policy.spent_today += amount;
        save_policy(&env, &policy);
        token::Client::new(&env, &policy.token).transfer(
            &env.current_contract_address(),
            &merchant,
            &amount,
        );
        env.events()
            .publish((symbol_short!("paid"), merchant), (amount, policy.spent_today));
        Ok(())
    }

    pub fn get_policy(env: Env) -> Result<Policy, Error> {
        load_policy(&env)
    }

    pub fn is_allowlisted(env: Env, merchant: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::Allowlist(merchant))
            .unwrap_or(false)
    }

    /// Amount spent in the current UTC day (0 after the day rolls over,
    /// even before the next payment writes the reset).
    pub fn spent_today(env: Env) -> Result<i128, Error> {
        let policy = load_policy(&env)?;
        if today(&env) != policy.spent_day {
            Ok(0)
        } else {
            Ok(policy.spent_today)
        }
    }

    /// Contract token balance available for payments.
    pub fn balance(env: Env) -> Result<i128, Error> {
        let policy = load_policy(&env)?;
        Ok(token::Client::new(&env, &policy.token).balance(&env.current_contract_address()))
    }
}

#[cfg(test)]
mod test;
