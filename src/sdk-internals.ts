import type {
    arkade,
    ArkProvider,
    CSVMultisigTapscript,
    IndexerProvider,
    Intent,
    Network,
} from "@arkade-os/sdk";

/**
 * Narrow runtime-checked boundary over the four `@arkade-os/sdk` `Arkade` client internals
 * that are not yet exposed as public properties (`arkProvider`, `indexer`, `network`,
 * `checkpoint`). Keeping every runtime check here isolates upstream SDK surface changes
 * to a single file.
 */
interface ArkadeClientInternals {
    arkProvider?: ArkProvider & {
        cosignOnchainTx?: (psbtBase64: string) => Promise<string>;
        registerIntent?: (req: {
            proof: string;
            message: Intent.RegisterMessage;
        }) => Promise<string>;
        deleteIntent?: (req: { proof: string; message: Intent.DeleteMessage }) => Promise<void>;
    };
    indexer?: IndexerProvider;
    network?: Network;
    checkpoint?: CSVMultisigTapscript.Type;
}

function internalsOf(client: arkade.Arkade): ArkadeClientInternals {
    return client as unknown as ArkadeClientInternals;
}

export function requireOnchainCosigner(
    client: arkade.Arkade,
): (psbtBase64: string) => Promise<string> {
    const provider = internalsOf(client).arkProvider;
    if (typeof provider?.cosignOnchainTx !== "function") {
        throw new Error("Arkade client lacks arkProvider.cosignOnchainTx (SubmitOnchainTx)");
    }
    return provider.cosignOnchainTx.bind(provider);
}

export function requireServerCheckpoint(client: arkade.Arkade): CSVMultisigTapscript.Type {
    const checkpoint = internalsOf(client).checkpoint;
    if (!checkpoint) {
        throw new Error("Arkade client lacks checkpoint tapscript");
    }
    return checkpoint;
}

export function requireReboardContext(client: arkade.Arkade): {
    arkProvider: ArkProvider;
    indexer: IndexerProvider;
    network: Network;
} {
    const { arkProvider, indexer, network } = internalsOf(client);
    if (
        !arkProvider ||
        typeof arkProvider.registerIntent !== "function" ||
        typeof arkProvider.deleteIntent !== "function" ||
        typeof arkProvider.getEventStream !== "function"
    ) {
        throw new Error("Arkade client lacks arkProvider intent/event methods for reboard()");
    }
    if (!indexer) {
        throw new Error("OptionShardVtxo.reboard requires an indexer on client");
    }
    if (!network) {
        throw new Error("Arkade client lacks network metadata for reboard()");
    }
    return { arkProvider, indexer, network };
}
