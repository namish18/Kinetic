export const state = { approvals: [], executed: false, cancelled: false };
export function reset() { state.approvals = []; state.executed = false; state.cancelled = false; }
export function config() {}
export const sansPrefix = value => value.replace(/^0x/, '');
export const withPrefix = value => '0x' + sansPrefix(value);
export async function query({ cadence }) {
    if (cadence.includes('isExecuted()')) return state.executed;
    if (cadence.includes('isCancelled()')) return state.cancelled;
    if (cadence.includes('getThreshold()')) return 1;
    if (cadence.includes('getPayoutIds()')) return ['1'];
    if (cadence.includes('getTreasurySummary()')) return { totalDeposited: '10', totalReserved: '1', totalPaidOut: '0', vaultBalance: '10', payoutCount: 1 };
    if (cadence.includes('getBalance()')) return '10';
    if (cadence.includes('getPayout(id:')) return { id: '1', amounts: { '0x1234567890abcdef': '1.0' }, totalAmount: '1.0', proposer: '0x1234567890abcdef', proposedAt: '1', approvals: [...state.approvals], approvalTimestamps: {} };
    throw new Error('Unexpected Flow query');
}
export async function mutate({ cadence }) {
    if (cadence.includes('approvePayout')) state.approvals.push('0x1234567890abcdef');
    else if (cadence.includes('cancelPayout')) state.cancelled = true;
    else if (cadence.includes('executePayout')) state.executed = true;
    else throw new Error('Unexpected Flow mutation');
    return 'fixture-transaction';
}
export const tx = () => ({ onceSealed: async () => ({ statusString: 'SEALED', events: [] }) });
