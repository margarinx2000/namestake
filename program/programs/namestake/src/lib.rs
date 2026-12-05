//! NameStake — a staked market on a naming decision.
//!
//! A host who is about to name something (a startup, an album, a baby)
//! posts a shortlist of 2-8 names. The crowd stakes SOL on which name the
//! host will pick. The host is the resolver: before the deadline they
//! reveal the shortlist (verified against the hash commitment made at
//! creation) and pick the winner. Backers of the chosen name get their
//! stake back plus a pro-rata share of the losers' pool, minus the host
//! fee. If the host never reveals, every staker is refunded in full and
//! the host's bond is split among the stakers instead.
//!
//! All funds live in the Market account itself (program-owned), above
//! its rent-exempt minimum. Payouts are direct lamport moves out of the
//! Market account; the accounting fields in Market guarantee the rent
//! reserve is never touched.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use solana_sha256_hasher::hashv;

declare_id!("9GViqagh1sy9hq6oUe6XMY8S6LJLFT9muH3gCdMEDAoY");

pub const MAX_OPTIONS: usize = 8;
pub const MAX_LABEL_BYTES: usize = 32;
/// Host fee is capped at 10% of the losers' pool.
pub const MAX_FEE_BPS: u16 = 1_000;
pub const BPS_DENOMINATOR: u128 = 10_000;

pub const STATUS_OPEN: u8 = 0;
pub const STATUS_REVEALED: u8 = 1;
pub const STATUS_EXPIRED: u8 = 2;
pub const NO_WINNER: u8 = u8::MAX;

/// Canonical shortlist encoding: for each option, in order, a u32
/// little-endian byte-length prefix followed by the UTF-8 bytes.
/// The commitment is the SHA-256 of the concatenation.
pub fn shortlist_commitment(options: &[String]) -> [u8; 32] {
    let mut parts: Vec<Vec<u8>> = Vec::with_capacity(options.len());
    for opt in options {
        let bytes = opt.as_bytes();
        let mut part = Vec::with_capacity(4 + bytes.len());
        part.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        part.extend_from_slice(bytes);
        parts.push(part);
    }
    let refs: Vec<&[u8]> = parts.iter().map(|p| p.as_slice()).collect();
    hashv(&refs).to_bytes()
}

/// Move lamports out of the (program-owned) Market account into a
/// recipient. Callers must have already checked the amount against the
/// market's accounting so the rent reserve is never spent.
fn pay_out(market: &AccountInfo, to: &AccountInfo, amount: u64) -> Result<()> {
    **market.try_borrow_mut_lamports()? = market
        .lamports()
        .checked_sub(amount)
        .ok_or(NameStakeError::AccountingOverflow)?;
    **to.try_borrow_mut_lamports()? = to
        .lamports()
        .checked_add(amount)
        .ok_or(NameStakeError::AccountingOverflow)?;
    Ok(())
}

#[program]
pub mod namestake {
    use super::*;

    /// Create a market. The host posts the shortlist labels, the hash
    /// commitment of the canonical shortlist (verified here against the
    /// labels, so the displayed list is bound from day one), the reveal
    /// deadline (longstop), the host fee in bps of the losers' pool, and
    /// a SOL bond that is forfeited to stakers if the host never reveals.
    pub fn create_market(
        ctx: Context<CreateMarket>,
        market_id: u64,
        options: Vec<String>,
        commitment: [u8; 32],
        reveal_deadline: i64,
        fee_bps: u16,
        bond_lamports: u64,
    ) -> Result<()> {
        require!(
            options.len() >= 2 && options.len() <= MAX_OPTIONS,
            NameStakeError::InvalidOptionCount
        );
        for opt in &options {
            require!(!opt.is_empty(), NameStakeError::EmptyLabel);
            require!(
                opt.len() <= MAX_LABEL_BYTES,
                NameStakeError::LabelTooLong
            );
        }
        require!(fee_bps <= MAX_FEE_BPS, NameStakeError::FeeTooHigh);
        let now = Clock::get()?.unix_timestamp;
        require!(
            reveal_deadline > now,
            NameStakeError::DeadlineNotInFuture
        );
        require!(bond_lamports > 0, NameStakeError::ZeroBond);
        require!(
            shortlist_commitment(&options) == commitment,
            NameStakeError::CommitmentMismatch
        );

        // Move the bond into the market account (on top of its rent).
        let cpi_ctx = CpiContext::new(
            ctx.accounts.system_program.key(),
            system_program::Transfer {
                from: ctx.accounts.host.to_account_info(),
                to: ctx.accounts.market.to_account_info(),
            },
        );
        system_program::transfer(cpi_ctx, bond_lamports)?;

        let market = &mut ctx.accounts.market;
        market.host = ctx.accounts.host.key();
        market.market_id = market_id;
        market.commitment = commitment;
        market.options = options;
        market.fee_bps = fee_bps;
        market.reveal_deadline = reveal_deadline;
        market.bond_lamports = bond_lamports;
        market.total_pool = 0;
        market.option_totals = [0; MAX_OPTIONS];
        market.status = STATUS_OPEN;
        market.winning_option = NO_WINNER;
        market.fee_amount = 0;
        market.winners_claimed_stake = 0;
        market.winnings_paid = 0;
        market.refunded_stake = 0;
        market.bond_paid = 0;
        market.host_settled = false;
        market.bump = ctx.bumps.market;
        Ok(())
    }

    /// Stake SOL on one option. One wallet may back several options
    /// (one Position per wallet per market, amounts tracked per option).
    /// The host is barred from staking in their own market. Staking is
    /// open strictly before the reveal deadline.
    pub fn stake(
        ctx: Context<Stake>,
        option_index: u8,
        amount: u64,
    ) -> Result<()> {
        let market_key = ctx.accounts.market.key();
        {
            let market = &ctx.accounts.market;
            require!(
                market.status == STATUS_OPEN,
                NameStakeError::MarketNotOpen
            );
            let now = Clock::get()?.unix_timestamp;
            require!(now < market.reveal_deadline, NameStakeError::StakingClosed);
            require!(
                ctx.accounts.staker.key() != market.host,
                NameStakeError::HostCannotStake
            );
            require!(
                (option_index as usize) < market.options.len(),
                NameStakeError::InvalidOptionIndex
            );
        }
        require!(amount > 0, NameStakeError::ZeroAmount);

        let cpi_ctx = CpiContext::new(
            ctx.accounts.system_program.key(),
            system_program::Transfer {
                from: ctx.accounts.staker.to_account_info(),
                to: ctx.accounts.market.to_account_info(),
            },
        );
        system_program::transfer(cpi_ctx, amount)?;

        let market = &mut ctx.accounts.market;
        let position = &mut ctx.accounts.position;
        if position.staker == Pubkey::default() {
            position.market = market_key;
            position.staker = ctx.accounts.staker.key();
            position.amounts = [0; MAX_OPTIONS];
            position.total = 0;
            position.claimed = false;
            position.refunded = false;
            position.bump = ctx.bumps.position;
        }
        let idx = option_index as usize;
        position.amounts[idx] = position.amounts[idx]
            .checked_add(amount)
            .ok_or(NameStakeError::AccountingOverflow)?;
        position.total = position
            .total
            .checked_add(amount)
            .ok_or(NameStakeError::AccountingOverflow)?;
        market.option_totals[idx] = market.option_totals[idx]
            .checked_add(amount)
            .ok_or(NameStakeError::AccountingOverflow)?;
        market.total_pool = market
            .total_pool
            .checked_add(amount)
            .ok_or(NameStakeError::AccountingOverflow)?;
        Ok(())
    }

    /// Reveal: the host re-presents the full shortlist (it must hash to
    /// the commitment) and picks the winning option. Allowed up to and
    /// including the deadline second. Fixes the host fee: fee_bps of the
    /// losers' pool, floored.
    pub fn reveal(
        ctx: Context<Reveal>,
        options: Vec<String>,
        winning_index: u8,
    ) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(
            market.status == STATUS_OPEN,
            NameStakeError::MarketNotOpen
        );
        let now = Clock::get()?.unix_timestamp;
        require!(
            now <= market.reveal_deadline,
            NameStakeError::RevealTooLate
        );
        require!(
            shortlist_commitment(&options) == market.commitment,
            NameStakeError::CommitmentMismatch
        );
        require!(
            (winning_index as usize) < market.options.len(),
            NameStakeError::InvalidOptionIndex
        );

        market.winning_option = winning_index;
        market.status = STATUS_REVEALED;
        let winners_total = market.option_totals[winning_index as usize];
        let losers_pool = market.total_pool - winners_total;
        // If nobody backed the winning option there is no redistribution
        // (claim() pays full refunds instead), so the fee is zero.
        market.fee_amount = if winners_total == 0 {
            0
        } else {
            ((losers_pool as u128 * market.fee_bps as u128) / BPS_DENOMINATOR)
                as u64
        };
        Ok(())
    }

    /// Claim after a reveal. A backer of the winning option receives
    /// their winning stake back in full plus a pro-rata share of the
    /// net losers' pool (losers' pool minus the host fee). Shares are
    /// floored per claim, except the final winner claim, which takes
    /// the exact remainder, so total winner payouts always equal
    /// (total pool - fee) to the lamport and no dust is stranded.
    ///
    /// Special case: if the revealed winning option has zero backers,
    /// there is nobody to redistribute to, so every staker instead
    /// claims a full refund of all their stakes here (the host fee is
    /// zero in that case; the host still recovers the bond via
    /// claim_host).
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(
            market.status == STATUS_REVEALED,
            NameStakeError::NotRevealed
        );
        let position = &mut ctx.accounts.position;
        require!(!position.claimed, NameStakeError::AlreadyClaimed);

        let winner_total = market.option_totals[market.winning_option as usize];
        let payout: u64;
        if winner_total == 0 {
            // Zero-backer winner: full-refund mode.
            require!(position.total > 0, NameStakeError::NothingToClaim);
            payout = position.total;
        } else {
            let my_win = position.amounts[market.winning_option as usize];
            require!(my_win > 0, NameStakeError::NothingToClaim);
            let losers_pool = market.total_pool - winner_total;
            let net_winnings = losers_pool - market.fee_amount;
            let share = if market.winners_claimed_stake + my_win == winner_total {
                // Final winner claim: exact remainder, no stranded dust.
                net_winnings - market.winnings_paid
            } else {
                ((my_win as u128 * net_winnings as u128) / winner_total as u128)
                    as u64
            };
            market.winners_claimed_stake = market
                .winners_claimed_stake
                .checked_add(my_win)
                .ok_or(NameStakeError::AccountingOverflow)?;
            market.winnings_paid = market
                .winnings_paid
                .checked_add(share)
                .ok_or(NameStakeError::AccountingOverflow)?;
            payout = my_win
                .checked_add(share)
                .ok_or(NameStakeError::AccountingOverflow)?;
        }
        position.claimed = true;
        let market_info = market.to_account_info();
        pay_out(
            &market_info,
            &ctx.accounts.staker.to_account_info(),
            payout,
        )?;
        Ok(())
    }

    /// Mark a market expired once the deadline has passed with no
    /// reveal. Permissionless. (claim_refund also performs this
    /// transition itself, so calling expire first is optional.)
    pub fn expire(ctx: Context<Expire>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(
            market.status == STATUS_OPEN,
            NameStakeError::MarketNotOpen
        );
        let now = Clock::get()?.unix_timestamp;
        require!(
            now > market.reveal_deadline,
            NameStakeError::MarketNotExpired
        );
        market.status = STATUS_EXPIRED;
        Ok(())
    }

    /// Refund after a no-reveal expiry: the staker gets every stake
    /// back in full, plus a pro-rata share of the forfeited host bond
    /// (share proportional to their stake over the total pool). Bond
    /// shares are floored per claim except the final refund, which
    /// takes the exact remainder of the bond.
    pub fn claim_refund(ctx: Context<Claim>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        if market.status == STATUS_OPEN {
            let now = Clock::get()?.unix_timestamp;
            require!(
                now > market.reveal_deadline,
                NameStakeError::MarketNotExpired
            );
            market.status = STATUS_EXPIRED;
        }
        require!(
            market.status == STATUS_EXPIRED,
            NameStakeError::RefundNotAvailable
        );
        let position = &mut ctx.accounts.position;
        require!(!position.refunded, NameStakeError::AlreadyRefunded);
        require!(position.total > 0, NameStakeError::NothingToClaim);

        let bond_share =
            if market.refunded_stake + position.total == market.total_pool {
                market.bond_lamports - market.bond_paid
            } else {
                ((position.total as u128 * market.bond_lamports as u128)
                    / market.total_pool as u128) as u64
            };
        market.refunded_stake = market
            .refunded_stake
            .checked_add(position.total)
            .ok_or(NameStakeError::AccountingOverflow)?;
        market.bond_paid = market
            .bond_paid
            .checked_add(bond_share)
            .ok_or(NameStakeError::AccountingOverflow)?;
        let payout = position
            .total
            .checked_add(bond_share)
            .ok_or(NameStakeError::AccountingOverflow)?;
        position.refunded = true;
        let market_info = market.to_account_info();
        pay_out(
            &market_info,
            &ctx.accounts.staker.to_account_info(),
            payout,
        )?;
        Ok(())
    }

    /// Host settlement. After a reveal: the host takes the fee plus
    /// their bond back. After an expiry in which nobody staked at all,
    /// there are no stakers to forfeit the bond to, so the host takes
    /// the bond back (fee is zero). In every other state this fails:
    /// in particular, after a no-reveal expiry with stakes present the
    /// bond belongs to the stakers and the host cannot reclaim it.
    pub fn claim_host(ctx: Context<ClaimHost>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(!market.host_settled, NameStakeError::AlreadySettled);
        let payout = if market.status == STATUS_REVEALED {
            market
                .fee_amount
                .checked_add(market.bond_lamports)
                .ok_or(NameStakeError::AccountingOverflow)?
        } else if market.status == STATUS_EXPIRED && market.total_pool == 0 {
            market.bond_lamports
        } else {
            return err!(NameStakeError::HostCannotClaim);
        };
        market.host_settled = true;
        let market_info = market.to_account_info();
        pay_out(
            &market_info,
            &ctx.accounts.host.to_account_info(),
            payout,
        )?;
        Ok(())
    }
}

// ------------------------- account contexts -------------------------

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub host: Signer<'info>,
    #[account(
        init,
        payer = host,
        space = 8 + Market::INIT_SPACE,
        seeds = [b"market", host.key().as_ref(), market_id.to_le_bytes().as_ref()],
        bump
    )]
    pub market: Account<'info, Market>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Stake<'info> {
    #[account(mut)]
    pub staker: Signer<'info>,
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        init_if_needed,
        payer = staker,
        space = 8 + Position::INIT_SPACE,
        seeds = [b"position", market.key().as_ref(), staker.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Reveal<'info> {
    #[account(mut)]
    pub host: Signer<'info>,
    #[account(mut, constraint = market.host == host.key() @ NameStakeError::NotHost)]
    pub market: Account<'info, Market>,
}

/// Shared by claim and claim_refund: the signer is the staker and the
/// payout recipient; the position must be theirs for this market.
#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub staker: Signer<'info>,
    #[account(mut)]
    pub market: Account<'info, Market>,
    #[account(
        mut,
        seeds = [b"position", market.key().as_ref(), staker.key().as_ref()],
        bump = position.bump,
        constraint = position.market == market.key() && position.staker == staker.key()
            @ NameStakeError::PositionMismatch
    )]
    pub position: Account<'info, Position>,
}

#[derive(Accounts)]
pub struct Expire<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
}

#[derive(Accounts)]
pub struct ClaimHost<'info> {
    #[account(mut)]
    pub host: Signer<'info>,
    #[account(mut, constraint = market.host == host.key() @ NameStakeError::NotHost)]
    pub market: Account<'info, Market>,
}

// ----------------------------- state -------------------------------

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub host: Pubkey,
    pub market_id: u64,
    /// SHA-256 of the canonical shortlist encoding (see
    /// `shortlist_commitment`).
    pub commitment: [u8; 32],
    #[max_len(8, 32)]
    pub options: Vec<String>,
    /// Host fee, basis points of the losers' pool only.
    pub fee_bps: u16,
    /// Longstop: staking requires now < deadline; reveal requires
    /// now <= deadline; refunds require now > deadline.
    pub reveal_deadline: i64,
    pub bond_lamports: u64,
    pub total_pool: u64,
    pub option_totals: [u64; MAX_OPTIONS],
    pub status: u8,
    pub winning_option: u8,
    /// Fixed at reveal: floor(losers_pool * fee_bps / 10_000).
    pub fee_amount: u64,
    /// Settlement accounting (see claim / claim_refund docs).
    pub winners_claimed_stake: u64,
    pub winnings_paid: u64,
    pub refunded_stake: u64,
    pub bond_paid: u64,
    pub host_settled: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub market: Pubkey,
    pub staker: Pubkey,
    /// Stake per option index.
    pub amounts: [u64; MAX_OPTIONS],
    pub total: u64,
    pub claimed: bool,
    pub refunded: bool,
    pub bump: u8,
}

// ----------------------------- errors -------------------------------

#[error_code]
pub enum NameStakeError {
    #[msg("A market needs between 2 and 8 options")]
    InvalidOptionCount,
    #[msg("Option labels cannot be empty")]
    EmptyLabel,
    #[msg("Option labels are capped at 32 bytes")]
    LabelTooLong,
    #[msg("Host fee exceeds the 1000 bps cap")]
    FeeTooHigh,
    #[msg("Reveal deadline must be in the future")]
    DeadlineNotInFuture,
    #[msg("A bond of at least 1 lamport is required")]
    ZeroBond,
    #[msg("Shortlist does not hash to the commitment")]
    CommitmentMismatch,
    #[msg("Market is not open")]
    MarketNotOpen,
    #[msg("Staking closed at the reveal deadline")]
    StakingClosed,
    #[msg("The host cannot stake in their own market")]
    HostCannotStake,
    #[msg("Option index out of range")]
    InvalidOptionIndex,
    #[msg("Stake amount must be positive")]
    ZeroAmount,
    #[msg("Only the host can do this")]
    NotHost,
    #[msg("Market has not been revealed")]
    NotRevealed,
    #[msg("Reveal deadline has passed")]
    RevealTooLate,
    #[msg("Nothing to claim for this position")]
    NothingToClaim,
    #[msg("Position already claimed")]
    AlreadyClaimed,
    #[msg("Position already refunded")]
    AlreadyRefunded,
    #[msg("Refunds are not available for this market")]
    RefundNotAvailable,
    #[msg("Deadline has not passed yet")]
    MarketNotExpired,
    #[msg("Host has already settled")]
    AlreadySettled,
    #[msg("Host cannot claim in this market state")]
    HostCannotClaim,
    #[msg("Position does not belong to this staker and market")]
    PositionMismatch,
    #[msg("Accounting overflow")]
    AccountingOverflow,
}
