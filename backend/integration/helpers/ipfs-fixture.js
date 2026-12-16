import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
const documents = new Map();
export async function createHelia() { return { stop: async () => documents.clear() }; }
export function json() {
    return {
        async add(value) {
            const bytes = new TextEncoder().encode(JSON.stringify(value));
            const cid = CID.createV1(0x0129, await sha256.digest(bytes));
            documents.set(cid.toString(), structuredClone(value));
            return cid;
        },
        async get(cid) {
            const value = documents.get(cid.toString());
            if (!value) throw new Error('Unexpected IPFS fixture CID');
            return structuredClone(value);
        },
    };
}
