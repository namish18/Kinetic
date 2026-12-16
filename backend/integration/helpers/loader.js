export async function resolve(specifier, context, nextResolve) {
    if (['helia', '@helia/json'].includes(specifier)) return { url: new URL('./ipfs-fixture.js', import.meta.url).href, shortCircuit: true };
    if (specifier === '@onflow/fcl') return { url: new URL('./flow-fixture.js', import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier, context);
}
