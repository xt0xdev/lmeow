// SPL vault for the LMEOW USDC bridge.
// USDC sits in a token account owned by the vault PDA. A deposit names the
// LMEOW address that should be minted. A release pays one burn id once.
use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

declare_id!("GBATG78DgsEhaRGNeAYwvV5YmzVd2E8uYkavxQnJmJMW");

const MAX_LMEOW_ADDRESS: usize = 90;

#[program]
pub mod lmeow_bridge {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        let config = &mut ctx.accounts.config;
        config.authority = ctx.accounts.authority.key();
        config.mint = ctx.accounts.mint.key();
        config.vault = ctx.accounts.vault.key();
        config.vault_token = ctx.accounts.vault_token.key();
        config.bump = ctx.bumps.config;
        config.vault_bump = ctx.bumps.vault;
        Ok(())
    }

    pub fn deposit(ctx: Context<Deposit>, amount: u64, lmeow_address: String) -> Result<()> {
        require!(amount > 0, BridgeError::ZeroAmount);
        require!(valid_lmeow_address(&lmeow_address), BridgeError::BadAddress);
        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.user_token.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault_token.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        msg!("LMEOW1 {}", lmeow_address);
        Ok(())
    }

    pub fn release(ctx: Context<Release>, amount: u64, burn_id: [u8; 64]) -> Result<()> {
        require!(amount > 0, BridgeError::ZeroAmount);
        require_keys_eq!(ctx.accounts.authority.key(), ctx.accounts.config.authority, BridgeError::BadAuthority);
        let receipt = &mut ctx.accounts.receipt;
        receipt.burn_id = burn_id;
        receipt.amount = amount;
        receipt.destination = ctx.accounts.destination.key();

        let mint_key = ctx.accounts.mint.key();
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[ctx.accounts.config.vault_bump]];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault_token.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.destination_token.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[seeds],
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        Ok(())
    }
}

fn valid_lmeow_address(address: &str) -> bool {
    address.len() <= MAX_LMEOW_ADDRESS
        && (address.starts_with("lmeow1") || address.starts_with("tlmeow1") || address.starts_with("rlmeow1"))
}

#[account]
pub struct BridgeConfig {
    pub authority: Pubkey,
    pub mint: Pubkey,
    pub vault: Pubkey,
    pub vault_token: Pubkey,
    pub bump: u8,
    pub vault_bump: u8,
}

impl BridgeConfig {
    pub const SIZE: usize = 8 + 32 + 32 + 32 + 32 + 1 + 1;
}

#[account]
pub struct ReleaseReceipt {
    pub burn_id: [u8; 64],
    pub amount: u64,
    pub destination: Pubkey,
}

impl ReleaseReceipt {
    pub const SIZE: usize = 8 + 64 + 8 + 32;
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub authority: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        init,
        payer = payer,
        space = BridgeConfig::SIZE,
        seeds = [b"config", mint.key().as_ref()],
        bump
    )]
    pub config: Account<'info, BridgeConfig>,
    /// CHECK: vault PDA owns the SPL token account
    #[account(seeds = [b"vault", mint.key().as_ref()], bump)]
    pub vault: UncheckedAccount<'info>,
    #[account(
        init,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = vault
    )]
    pub vault_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    pub user: Signer<'info>,
    #[account(
        mut,
        constraint = user_token.owner == user.key() @ BridgeError::BadTokenAccount,
        constraint = user_token.mint == mint.key() @ BridgeError::BadMint
    )]
    pub user_token: Account<'info, TokenAccount>,
    #[account(
        mut,
        address = config.vault_token @ BridgeError::BadVault,
        constraint = vault_token.mint == mint.key() @ BridgeError::BadMint
    )]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(address = config.mint @ BridgeError::BadMint)]
    pub mint: Account<'info, Mint>,
    #[account(seeds = [b"config", mint.key().as_ref()], bump = config.bump)]
    pub config: Account<'info, BridgeConfig>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(amount: u64, burn_id: [u8; 64])]
pub struct Release<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        seeds = [b"config", mint.key().as_ref()],
        bump = config.bump,
        has_one = mint @ BridgeError::BadMint,
        has_one = vault_token @ BridgeError::BadVault
    )]
    pub config: Account<'info, BridgeConfig>,
    /// CHECK: vault PDA signs the SPL transfer
    #[account(seeds = [b"vault", mint.key().as_ref()], bump = config.vault_bump, address = config.vault @ BridgeError::BadVault)]
    pub vault: UncheckedAccount<'info>,
    #[account(mut, address = config.vault_token @ BridgeError::BadVault)]
    pub vault_token: Account<'info, TokenAccount>,
    /// CHECK: destination wallet that receives the SPL token account
    pub destination: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = authority,
        associated_token::mint = mint,
        associated_token::authority = destination
    )]
    pub destination_token: Account<'info, TokenAccount>,
    pub mint: Account<'info, Mint>,
    #[account(
        init,
        payer = authority,
        space = ReleaseReceipt::SIZE,
        seeds = [b"release", &burn_id[..32], &burn_id[32..]],
        bump
    )]
    pub receipt: Account<'info, ReleaseReceipt>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[error_code]
pub enum BridgeError {
    #[msg("amount must be above zero")]
    ZeroAmount,
    #[msg("LMEOW address is not valid")]
    BadAddress,
    #[msg("only the bridge authority can release USDC")]
    BadAuthority,
    #[msg("token account does not match")]
    BadTokenAccount,
    #[msg("mint does not match the vault")]
    BadMint,
    #[msg("vault account does not match")]
    BadVault,
}
