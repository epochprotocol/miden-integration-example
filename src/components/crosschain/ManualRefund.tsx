import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  getAccount,
  sendTransaction,
  waitForTransactionReceipt,
} from "wagmi/actions";
import { useAccount, useConfig } from "wagmi";
import { decodeFunctionData, isHex, parseAbi } from "viem";
import { getMidenNetworkConfig } from "../../config/miden";
import {
  getTestnetChainName,
  isSupportedTestnetEvmChain,
} from "../../constants/chains";
import { Button } from "../ui/button";

const compactAddress = "0x00000000000000171ede64904551eedf3c6c9788";
const refundAbi = parseAbi([
  "function allocatedTransfer((bytes allocatorData, uint256 nonce, uint256 expires, uint256 id, (uint256 claimant, uint256 amount)[] recipients) transfer) returns (bool)",
]);

type RefundIntent = {
  chainId: string;
  hash: string;
  compact: { nonce: string; sponsor: string };
};

export function ManualRefund() {
  const { address } = useAccount();
  const config = useConfig();
  const [opened, setOpened] = useState(false);
  const [selection, setSelection] = useState("");
  const allocator = getMidenNetworkConfig().allocatorUrl?.replace(/\/+$/, "");
  const intents = useQuery({
    queryKey: ["refund-compacts", allocator, address],
    enabled: opened && !!address && !!allocator,
    queryFn: async ({ signal }) => {
      const response = await fetch(`${allocator}/compacts?address=${address}`, {
        signal,
      });
      if (response.status === 404) return [];
      if (!response.ok) throw new Error("Could not load your Compacts");
      const records: RefundIntent[] = await response.json();
      return records.filter(
        ({ chainId, compact, hash }) =>
          isSupportedTestnetEvmChain(Number(chainId)) &&
          /^0x[0-9a-f]{64}$/i.test(hash) &&
          /^(0x[0-9a-f]+|[0-9]+)$/i.test(compact.nonce) &&
          compact.sponsor.toLowerCase() === address?.toLowerCase(),
      );
    },
  });

  const selected = intents.data?.find(
    (intent) => `${intent.chainId}:${intent.hash}` === selection,
  );
  const refund = useMutation({
    mutationFn: async (intent: RefundIntent) => {
      const chainId = Number(intent.chainId);
      const { address: sponsor, chainId: connectedChain } = getAccount(config);
      if (
        !sponsor ||
        sponsor.toLowerCase() !== intent.compact.sponsor.toLowerCase()
      ) {
        throw new Error("Connect the original sponsor wallet.");
      }
      if (connectedChain !== chainId) {
        throw new Error(
          `Switch your wallet to ${getTestnetChainName(chainId)}.`,
        );
      }
      const response = await fetch(`${allocator}/manual-refund-calldata`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          claimHash: intent.hash,
          chainId: String(chainId),
          nonce: intent.compact.nonce,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const tx = await response.json().catch(() => null);
      if (response.status === 404 && tx?.message === "API route not found") {
        throw new Error(
          "Manual refunds are unavailable on this allocator. Use an allocator that exposes the manual refund endpoint.",
        );
      }
      if (!response.ok) {
        throw new Error(
          typeof tx?.error === "string"
            ? tx.error
            : `Refund request failed (HTTP ${response.status}).`,
        );
      }
      if (
        typeof tx?.to !== "string" ||
        tx.to.toLowerCase() !== compactAddress ||
        tx.value !== "0" ||
        !isHex(tx.calldata)
      ) {
        throw new Error(
          "The allocator returned an invalid refund transaction.",
        );
      }
      const {
        args: [transfer],
      } = decodeFunctionData({ abi: refundAbi, data: tx.calldata });
      if (
        transfer.nonce !== BigInt(intent.compact.nonce) ||
        transfer.recipients.length !== 1 ||
        transfer.recipients[0].claimant !== BigInt(sponsor)
      ) {
        throw new Error(
          "The refund transaction does not match this Compact and sponsor.",
        );
      }
      const hash = await sendTransaction(config, {
        account: sponsor,
        chainId,
        to: compactAddress,
        data: tx.calldata,
        value: 0n,
      });
      const receipt = await waitForTransactionReceipt(config, {
        chainId,
        hash,
      });
      if (receipt.status !== "success")
        throw new Error(`Refund transaction reverted: ${hash}`);
      return hash;
    },
  });

  return (
    <section className="space-y-3 border-t border-neutral-200 pt-4">
      <Button
        variant="outline"
        aria-expanded={opened}
        onClick={() => setOpened(!opened)}
      >
        {opened ? "Hide manual refund" : "Manual refund"}
      </Button>
      {opened && (
        <div className="space-y-3">
          {!address ? (
            <p>Connect the EVM wallet that funded the intent.</p>
          ) : !allocator ? (
            <p>The allocator URL is missing.</p>
          ) : intents.isPending ? (
            <p role="status">Loading your Compacts…</p>
          ) : intents.isError ? (
            <p role="alert">{intents.error.message}</p>
          ) : !intents.data?.length ? (
            <p>No EVM testnet Compacts found for this wallet.</p>
          ) : (
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (selected) refund.mutate(selected);
              }}
            >
              <label className="block text-sm">
                Compact
                <select
                  className="mt-1 block w-full rounded-md border p-2"
                  value={selected ? selection : ""}
                  disabled={refund.isPending}
                  onChange={(event) => {
                    setSelection(event.target.value);
                    refund.reset();
                  }}
                >
                  <option value="">Select an intent</option>
                  {intents.data.map((intent) => {
                    const key = `${intent.chainId}:${intent.hash}`;
                    return (
                      <option key={key} value={key}>
                        {getTestnetChainName(intent.chainId)} ·{" "}
                        {intent.hash.slice(0, 10)}…{intent.hash.slice(-8)}
                      </option>
                    );
                  })}
                </select>
              </label>
              <Button
                type="submit"
                disabled={!selected || refund.isPending || refund.isSuccess}
              >
                {refund.isPending
                  ? "Waiting for refund…"
                  : "Request and submit refund"}
              </Button>
            </form>
          )}
          {refund.isError && (
            <p role="alert" className="text-sm text-red-700">
              {refund.error.message}
            </p>
          )}
          {refund.isSuccess && (
            <p role="status" className="break-all text-sm">
              Refund confirmed · {refund.data}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
