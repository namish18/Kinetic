import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import IdentityKeyManager from '../IdentityKeyManager.jsx'
import { unlockContributorKey } from '../../lib/identity.js'

vi.mock('../../lib/identity.js', () => ({
  unlockContributorKey: vi.fn(),
  importEncryptedKeyBackup: vi.fn(),
  exportEncryptedKeyBackup: vi.fn(),
  rotateContributorKey: vi.fn(),
  revokeContributorKey: vi.fn(),
  publicKeyToDidKey: vi.fn(() => 'did:key:zTestDid'),
}))

const PASSPHRASE = 'correct horse battery'

function typePassphrase(value) {
  fireEvent.change(screen.getByLabelText(/Vault \/ backup passphrase/), {
    target: { value },
  })
}

describe('IdentityKeyManager', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('keeps unlock disabled until the passphrase is at least 12 characters', () => {
    render(<IdentityKeyManager />)

    const unlock = screen.getByRole('button', { name: /Unlock \/ create vault/ })
    expect(unlock).toBeDisabled()

    typePassphrase('short')
    expect(unlock).toBeDisabled()

    typePassphrase(PASSPHRASE)
    expect(unlock).toBeEnabled()
  })

  it('keeps export, rotate and revoke disabled before a vault is unlocked', () => {
    render(<IdentityKeyManager token="tok" />)

    expect(screen.getByRole('button', { name: /Export encrypted backup/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Rotate key/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Revoke key/ })).toBeDisabled()
  })

  it('unlocks the vault and shows the DID', async () => {
    unlockContributorKey.mockResolvedValue({ publicKey: new Uint8Array(32) })
    render(<IdentityKeyManager username="ada" />)

    typePassphrase(PASSPHRASE)
    fireEvent.click(screen.getByRole('button', { name: /Unlock \/ create vault/ }))

    expect(await screen.findByText(/Unlocked DID: did:key:zTestDid/)).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Key vault unlocked.')
    expect(unlockContributorKey).toHaveBeenCalledWith('ada', PASSPHRASE)
  })

  it('shows the error when unlocking fails', async () => {
    unlockContributorKey.mockRejectedValue(new Error('Could not unlock key.'))
    render(<IdentityKeyManager />)

    typePassphrase(PASSPHRASE)
    fireEvent.click(screen.getByRole('button', { name: /Unlock \/ create vault/ }))

    expect(await screen.findByRole('status')).toHaveTextContent('Could not unlock key.')
  })

  it('keeps rotate and revoke disabled without a token even after unlocking', async () => {
    unlockContributorKey.mockResolvedValue({ publicKey: new Uint8Array(32) })
    render(<IdentityKeyManager />)

    typePassphrase(PASSPHRASE)
    fireEvent.click(screen.getByRole('button', { name: /Unlock \/ create vault/ }))
    await screen.findByText(/Unlocked DID/)

    expect(screen.getByRole('button', { name: /Export encrypted backup/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Rotate key/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Revoke key/ })).toBeDisabled()
  })
})
