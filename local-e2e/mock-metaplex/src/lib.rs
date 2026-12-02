//! Local-validator stand-in for Metaplex Token Metadata (same job as `mock_metaplex` in
//! tests/tests/flow.rs): accepts CreateMetadataAccountV3 (tag 33) from ringside_launch, checks the
//! metadata PDA and signers, and creates the metadata account holding the instruction data.
//! Load it at the real Metaplex program id; NOT the real program, never deploy it anywhere public.
use solana_program::{
    account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, program::invoke_signed, program_error::ProgramError,
    pubkey::Pubkey, system_instruction,
};

entrypoint!(process);

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.first() != Some(&33) || accounts.len() < 6 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (metadata, mint, mint_auth, payer, update_auth, system) = (&accounts[0], &accounts[1], &accounts[2], &accounts[3], &accounts[4], &accounts[5]);
    let (pda, bump) = Pubkey::find_program_address(&[b"metadata", program_id.as_ref(), mint.key.as_ref()], program_id);
    if *metadata.key != pda || !mint_auth.is_signer || !payer.is_signer || !update_auth.is_signer || !metadata.data_is_empty() {
        return Err(ProgramError::InvalidArgument);
    }
    invoke_signed(
        &system_instruction::create_account(payer.key, metadata.key, 10_000_000, data.len() as u64, program_id),
        &[payer.clone(), metadata.clone(), system.clone()],
        &[&[b"metadata", program_id.as_ref(), mint.key.as_ref(), &[bump]]],
    )?;
    metadata.try_borrow_mut_data()?.copy_from_slice(data);
    Ok(())
}
