import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import OrbitingEcosystem from '../OrbitingEcosystem.jsx'

describe('OrbitingEcosystem', () => {
  it('renders the Kinetic nucleus and every ecosystem partner', () => {
    render(<OrbitingEcosystem />)

    expect(screen.getByText('KINETIC')).toBeInTheDocument()
    for (const partner of ['Flow Blockchain', 'Protocol Labs', 'IPFS / Helia', 'Ceramic Network']) {
      expect(screen.getByText(partner)).toBeInTheDocument()
    }
    expect(screen.getByText('Settlement Layer')).toBeInTheDocument()
  })
})
