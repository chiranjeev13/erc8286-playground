import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Hint } from "@/components/Hint";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardPanel, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { toastManager } from "@/components/ui/toast";

/** One contiguous part of a signature, for the byte map. */
interface Segment {
  name: string;
  bytes: number;
  color: string;
  hint: string;
}

const N = 16;
/** leanSPHINCS, as LeanSphincsVerifier reads it: R, then 24 FORS trees (secret + 10-node auth
 * path), then 3 hypertree layers (counter, 64 WOTS chains of w=4, auth path of 8, 8 and 10
 * nodes). 16 + 24*176 + 1156 + 1156 + 1188 = 7740. */
const LAYERS = [
  { height: 8, what: "the FORS key" },
  { height: 8, what: "the bottom tree's root" },
  { height: 10, what: "the middle tree's root, up to PK.root" },
];
const PQ_SEGMENTS: Segment[] = [
  { name: "R", bytes: N, color: "bg-foreground", hint: "Randomizer, 16 bytes. The digest that picks the FORS leaves and the bottom tree is keccak(R || public key || message)." },
  ...Array.from({ length: 24 }, (_, i) => ({
    name: `FORS ${i + 1}`,
    bytes: N * (1 + 10),
    color: i % 2 ? "bg-info" : "bg-info/60",
    hint: `FORS tree ${i + 1} of 24: one revealed secret (16 bytes) and a 10-node authentication path (160 bytes). Each tree signs 10 bits of the digest.`,
  })),
  ...LAYERS.map((l, i) => ({
    name: `Layer ${i + 1}`,
    bytes: 4 + N * (64 + l.height),
    color: i % 2 ? "bg-warning" : "bg-warning/60",
    hint: `Hypertree layer ${i + 1} of 3: a 4-byte counter, a one-time signature of ${l.what} (64 chains of w=4, 1,024 bytes) and a ${l.height}-node authentication path (${N * l.height} bytes).`,
  })),
];
const ECDSA_SEGMENTS: Segment[] = [
  { name: "r", bytes: 32, color: "bg-info", hint: "x-coordinate of the nonce point, 32 bytes" },
  { name: "s", bytes: 32, color: "bg-warning", hint: "proof scalar, 32 bytes" },
  { name: "v", bytes: 1, color: "bg-foreground", hint: "recovery id, 1 byte" },
];
const PQ_BYTES = 7740;
const ECDSA_BYTES = 65;

export interface SignatureInfo {
  hex: string;
  /** Milliseconds spent signing in this browser. */
  ms?: number;
}

/** A signature's structure, as a bar of bytes to scale. The hex is behind a toggle. */
export function SignatureView({ sig }: { sig: SignatureInfo }) {
  const [copied, setCopied] = useState(false);
  const bytes = (sig.hex.length - 2) / 2;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(sig.hex);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toastManager.add({ type: "error", title: "Could not copy" });
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>The post-quantum signature</CardTitle>
        <CardDescription>
          <Hint text="leanSPHINCS, hash-based. LeanSphincsVerifier recomputes the FORS roots and walks the hypertree back up to PK.root: nothing but keccak256.">
            {bytes.toLocaleString("en-US")} bytes, {Math.round(PQ_BYTES / ECDSA_BYTES)} times an ECDSA signature. It is nothing but hashes and the preimages that open them.
          </Hint>
          {sig.ms !== undefined && <> Signed in this browser in {Math.round(sig.ms).toLocaleString("en-US")} ms.</>}
        </CardDescription>
      </CardHeader>
      <CardPanel className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <ByteBar segments={PQ_SEGMENTS} total={PQ_BYTES} label="This signature" />
          <ByteBar segments={ECDSA_SEGMENTS} total={PQ_BYTES} label="An ECDSA signature, to the same scale" />
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {[PQ_SEGMENTS[0]!, PQ_SEGMENTS[1]!, PQ_SEGMENTS[25]!].map((s) => (
            <span key={s.name} className="inline-flex items-center gap-1.5">
              <span className={`inline-block size-2.5 rounded-sm ${s.color}`} />
              <Hint text={s.hint}>
                {s.name.startsWith("FORS") ? "24 FORS trees, 176 bytes each" : s.name.startsWith("Layer") ? "3 hypertree layers, about 1,160 bytes each" : `${s.name}, ${s.bytes} byte${s.bytes > 1 ? "s" : ""}`}
              </Hint>
            </span>
          ))}
        </div>
        <Collapsible>
          <div className="flex items-center gap-2">
            <CollapsibleTrigger render={<Button variant="outline" size="sm" />}>Show the bytes</CollapsibleTrigger>
            <Button variant="ghost" size="sm" onClick={() => void copy()}>
              {copied ? <Check className="text-success" /> : <Copy />} Copy
            </Button>
          </div>
          <CollapsiblePanel>
            <pre className="mt-3 max-h-64 overflow-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap">{sig.hex}</pre>
          </CollapsiblePanel>
        </Collapsible>
      </CardPanel>
    </Card>
  );
}

function ByteBar({ segments, total, label }: { segments: Segment[]; total: number; label: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="flex h-5 w-full overflow-hidden rounded-sm bg-muted">
        {segments.map((s, i) => (
          <span key={i} className={`h-full ${s.color} border-e border-background last:border-e-0`} style={{ width: `${(s.bytes / total) * 100}%`, minWidth: s.bytes >= 16 ? 2 : 1 }} title={`${s.name}: ${s.bytes} bytes`} />
        ))}
      </div>
    </div>
  );
}
