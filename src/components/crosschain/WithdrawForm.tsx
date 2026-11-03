import { useEffect, useState } from "react";
import { useAccount, useChainId } from "wagmi";
import { toast } from "sonner";
import { isAddress } from "viem";
import { MIDEN_VIRTUAL_CHAIN_ID } from "@epoch-protocol/epoch-intents-sdk";
import type { MidenAccount, EVMToMidenIntentParams } from "../../types/miden";
import type { EVMToMidenQuote } from "../../services/epoch-bridge";
import { truncateHash } from "../../lib/explorers";
import { readDepositHash, readIntentError } from "../../lib/intent-result";
import { findEvmToken } from "../../constants/evm-tokens";
import { getMidenNetworkConfig } from "../../config/miden";
import { Button } from "@/components/ui/button";
import {
  CUSTOM_TOKEN_DEFAULT_DECIMALS,
  WITHDRAW_TOKENS,
} from "./withdraw/withdraw-tokens";
import {
  WITHDRAW_DEPOSIT_TOAST_ID,
  WITHDRAW_SETTLE_TOAST_ID,
} from "./withdraw/withdraw-toasts";
import { WithdrawTokenFields } from "./withdraw/WithdrawTokenFields";
import { WithdrawAccountFields } from "./withdraw/WithdrawAccountFields";
import { WithdrawQuoteSummary } from "./withdraw/WithdrawQuoteSummary";
import type { ResourceLockStatus } from "@epoch-protocol/epoch-intents-sdk";

interface Props {
  accounts: MidenAccount[];
  onFetchQuote: (params: EVMToMidenIntentParams) => Promise<void>;
  onConfirmWithdraw: () => Promise<unknown>;
  onClearQuote: () => void;
  pendingQuote: EVMToMidenQuote | null;
  isFetchingQuote: boolean;
  isLoading: boolean;
  isSDKReady: boolean;
  resourceLockStatus?: ResourceLockStatus | null;
}

export function WithdrawForm({
  accounts,
  onFetchQuote,
  onConfirmWithdraw,
  onClearQuote,
  pendingQuote,
  isFetchingQuote,
  isLoading,
  isSDKReady,
  resourceLockStatus,
}: Props) {
  const [evmToken, setEvmToken] = useState(WITHDRAW_TOKENS[0].address);
  const [customToken, setCustomToken] = useState("");
  const [minTokenOut, setMinTokenOut] = useState("1000000");
  const [midenRecipientInput, setMidenRecipientInput] = useState("");
  const [midenFaucetId, setMidenFaucetId] = useState(
    () => getMidenNetworkConfig().defaultFaucetId,
  );
  const [status, setStatus] = useState("");

  useEffect(() => {
    if (!resourceLockStatus) return;
    const labels: Record<ResourceLockStatus["phase"], string> = {
      "compact-prepared": "Preparing Compact deposit…",
      "awaiting-approval": "Approve token spending in your wallet…",
      "approval-confirmed": "Approval confirmed — preparing Compact deposit…",
      "awaiting-deposit": "Confirm Compact deposit in your wallet…",
      "deposit-confirmed":
        "Deposit confirmed — submitting the intent to Epoch…",
      "submitting-allocation":
        "Deposit confirmed — submitting the intent to Epoch…",
      "allocation-accepted": "Intent accepted — polling for Miden settlement…",
    };
    setStatus(labels[resourceLockStatus.phase]);
  }, [resourceLockStatus]);

  const { address: connectedAddress } = useAccount();
  const walletChainId = useChainId();

  // Defaults to the connected wallet until the user types their own.
  const midenRecipientId = midenRecipientInput || (accounts[0]?.id ?? "");

  const resolvedFaucetId = midenFaucetId.trim();
  const finalToken = (evmToken === "" ? customToken : evmToken).trim();
  // Resolve decimals via the canonical EVM token map first (case-insensitive
  // address match). Custom / unknown tokens fall back to 18 — the SIO testnet
  // default. Do NOT trust a stale entry from `WITHDRAW_TOKENS` matched by exact
  // string equality; the canonical lookup is normalized.
  const selectedToken = findEvmToken(finalToken);
  const evmTokenDecimals =
    selectedToken?.decimals ?? CUSTOM_TOKEN_DEFAULT_DECIMALS;

  const buildParams = (): EVMToMidenIntentParams => {
    if (!connectedAddress) {
      throw new Error("Connect EVM wallet first");
    }
    return {
      sourceChainId: walletChainId,
      destinationChainId: MIDEN_VIRTUAL_CHAIN_ID,
      evmSourceAddress: connectedAddress,
      evmTokenAddress: finalToken,
      evmTokenDecimals,
      midenRecipientId,
      midenFaucetId: resolvedFaucetId,
      minTokenOut: minTokenOut.trim(),
    };
  };

  const canQuote =
    isSDKReady &&
    !!connectedAddress &&
    walletChainId > 0 &&
    !!midenRecipientId &&
    !!resolvedFaucetId &&
    isAddress(finalToken, { strict: false }) &&
    minTokenOut.trim() !== "" &&
    minTokenOut.trim() !== "0";

  const handleGetQuote = () => {
    if (!isAddress(finalToken, { strict: false })) {
      toast.error("Select or enter a valid source token address");
      return;
    }
    void toast.promise(
      (async () => {
        setStatus("Fetching withdraw quote…");
        await onFetchQuote(buildParams());
        setStatus("Quote ready — review below, then confirm.");
        return "Quote ready";
      })(),
      {
        loading: "Fetching quote…",
        success: (msg) => msg,
        error: (err) => {
          const msg = err instanceof Error ? err.message : "Quote failed";
          setStatus(msg);
          return msg;
        },
      },
    );
  };

  const handleConfirm = async () => {
    // Two-stage toast: (1) Compact deposit signature/confirmation,
    // (2) SIO Miden settlement — dismissed by parent WithdrawTab once the
    // synthetic Miden row appears in the status poll.
    setStatus("Preparing Compact deposit…");
    toast.loading("Preparing Compact deposit…", {
      id: WITHDRAW_DEPOSIT_TOAST_ID,
    });
    try {
      const result = await onConfirmWithdraw();
      const solverError = readIntentError(result);
      if (solverError) throw new Error(solverError);

      const depositHash = readDepositHash(result);

      if (depositHash) {
        toast.success(
          `Compact deposit confirmed · ${truncateHash(depositHash)}`,
          {
            id: WITHDRAW_DEPOSIT_TOAST_ID,
          },
        );
        setStatus(
          `Deposit confirmed (${truncateHash(depositHash)}) — polling for Miden settlement…`,
        );
      } else {
        toast.success("Intent submitted", { id: WITHDRAW_DEPOSIT_TOAST_ID });
        setStatus("Intent submitted — polling for Miden settlement…");
      }

      // Hold a loading toast until the parent component sees a Miden settlement row.
      toast.loading("Waiting for SIO Miden settlement…", {
        id: WITHDRAW_SETTLE_TOAST_ID,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      toast.error(`Error: ${msg}`, { id: WITHDRAW_DEPOSIT_TOAST_ID });
      toast.dismiss(WITHDRAW_SETTLE_TOAST_ID);
      setStatus(`Error: ${msg}`);
    }
  };

  const handleSelectToken = (address: string) => {
    setEvmToken(address);
    setCustomToken("");
    onClearQuote();
  };

  return (
    <div className="ui-card">
      <h2 className="text-base font-semibold text-neutral-900">
        Intent details
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-neutral-600">
        Pay native ETH or an ERC-20 on the EVM chain below, set min Miden out,
        then <strong>Get quote</strong> (same allocator flow as Cross-chain
        deposit).
      </p>

      <div className="mt-4 space-y-4">
        <WithdrawTokenFields
          walletChainId={walletChainId}
          evmToken={evmToken}
          customToken={customToken}
          minTokenOut={minTokenOut}
          onEvmTokenChange={handleSelectToken}
          onCustomTokenChange={(v) => {
            setCustomToken(v);
            onClearQuote();
          }}
          onMinTokenOutChange={(v) => {
            setMinTokenOut(v);
            onClearQuote();
          }}
        />

        <WithdrawAccountFields
          connectedAddress={connectedAddress}
          midenRecipientId={midenRecipientId}
          midenFaucetId={midenFaucetId}
          onMidenRecipientIdChange={(v) => {
            setMidenRecipientInput(v);
            onClearQuote();
          }}
          onMidenFaucetIdChange={(v) => {
            setMidenFaucetId(v);
            onClearQuote();
          }}
        />

        {pendingQuote && (
          <WithdrawQuoteSummary
            quote={pendingQuote}
            displayDecimals={evmTokenDecimals}
            fallbackSymbol={selectedToken?.symbol}
            onClearQuote={onClearQuote}
          />
        )}

        {!pendingQuote ? (
          <Button
            type="button"
            className="w-full"
            size="lg"
            onClick={handleGetQuote}
            disabled={isFetchingQuote || !canQuote}
          >
            {isFetchingQuote ? "Fetching quote…" : "Get quote"}
          </Button>
        ) : (
          <Button
            type="button"
            className="w-full"
            size="lg"
            onClick={() => void handleConfirm()}
            disabled={isLoading}
          >
            {isLoading ? "Processing…" : "Confirm & sign"}
          </Button>
        )}

        {!isSDKReady && (
          <p className="text-xs text-amber-800">
            Epoch SDK not ready — connect your EVM wallet above.
          </p>
        )}

        {status && (
          <p
            className={`text-sm ${status.startsWith("Error") ? "text-red-600" : "text-amber-800"}`}
          >
            {status}
          </p>
        )}
      </div>
    </div>
  );
}
