import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AntiGamingBadge from '../AntiGamingBadge.jsx'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('AntiGamingBadge', () => {
  it('shows 100% Normal with no timestamps and does not call the backend', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    render(<AntiGamingBadge timestamps={[]} />)

    expect(await screen.findByText('100.0%')).toBeInTheDocument()
    expect(screen.getByText('Normal')).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows a loading state while the score request is in flight', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))

    render(<AntiGamingBadge timestamps={[Date.now()]} />)

    expect(screen.getByText(/Computing MSTS velocity vector/)).toBeInTheDocument()
  })

  it('renders the penalty multiplier and warning when the backend applies one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ penaltyMultiplier: 0.5, status: 'High velocity' }),
      })),
    )

    render(<AntiGamingBadge timestamps={[1, 2, 3]} />)

    expect(await screen.findByText('50.0%')).toBeInTheDocument()
    expect(screen.getByText('High velocity')).toBeInTheDocument()
    expect(screen.getByText(/Diminishing Returns Active/)).toBeInTheDocument()
  })

  it('falls back to 100% when the backend request fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down')
      }),
    )

    render(<AntiGamingBadge timestamps={[1]} />)

    expect(await screen.findByText('100.0%')).toBeInTheDocument()
    expect(screen.getByText('Normal')).toBeInTheDocument()
  })

  it('falls back to 100% on a non-ok backend response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, json: async () => ({}) })),
    )

    render(<AntiGamingBadge timestamps={[1]} />)

    expect(await screen.findByText('100.0%')).toBeInTheDocument()
  })
})
