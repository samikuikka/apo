"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  updateFailureGroupingSettings,
  type FailureGroupingSettings,
} from "@/lib/failure-grouping-api";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

interface SettingsDialogProps {
  settings: FailureGroupingSettings | null;
  projectId: string;
  onSaved: (next: FailureGroupingSettings) => void;
  asSetup?: boolean;
  setupLabel?: string;
}

export default function SettingsDialog({
  settings,
  projectId,
  onSaved,
  asSetup = false,
  setupLabel = "Add API Key & Turn On",
}: SettingsDialogProps) {
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState(asSetup ? true : (settings?.enabled ?? false));
  const [baseUrl, setBaseUrl] = useState(settings?.base_url ?? DEFAULT_BASE_URL);
  const [apiKey, setApiKey] = useState("");
  const [summaryModel, setSummaryModel] = useState(settings?.summary_model ?? "");
  const [embeddingModel, setEmbeddingModel] = useState(settings?.embedding_model ?? "");
  const [windowDays, setWindowDays] = useState(windowText(settings));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleOpenChange(nextOpen: boolean) {
    if (nextOpen) {
      // From the off card, pre-check Enabled so pasting a key and saving turns
      // grouping on in one step.
      setEnabled(asSetup ? true : (settings?.enabled ?? false));
      setBaseUrl(settings?.base_url ?? DEFAULT_BASE_URL);
      setApiKey("");
      setSummaryModel(settings?.summary_model ?? "");
      setEmbeddingModel(settings?.embedding_model ?? "");
      setWindowDays(windowText(settings));
      setError(null);
    }
    setOpen(nextOpen);
  }

  async function save() {
    const trimmedBaseUrl = baseUrl.trim();
    if (!trimmedBaseUrl) {
      setError("Base URL is required.");
      return;
    }
    const trimmedKey = apiKey.trim();
    const trimmedSummary = summaryModel.trim();
    const trimmedEmbedding = embeddingModel.trim();
    const trimmedWindow = windowDays.trim();
    const window = trimmedWindow === "" ? 0 : Number(trimmedWindow);
    if (!Number.isInteger(window) || window < 0) {
      setError("Window must be a whole number of days, or empty to keep every run.");
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const next = await updateFailureGroupingSettings(projectId, {
        enabled,
        base_url: trimmedBaseUrl,
        ...(trimmedKey ? { api_key: trimmedKey } : {}),
        ...(trimmedSummary ? { summary_model: trimmedSummary } : {}),
        // Empty is a choice (group with the summary model), so send any change.
        ...(trimmedEmbedding !== (settings?.embedding_model ?? "")
          ? { embedding_model: trimmedEmbedding }
          : {}),
        ...(window !== (settings?.window_days ?? 0) ? { window_days: window } : {}),
      });
      onSaved(next);
      setOpen(false);
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : "Saving failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button variant={asSetup ? "default" : "outline"} type="button">
          {asSetup ? setupLabel : "Settings"}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Model Connection</DialogTitle>
          <DialogDescription>
            Per project. Every model call bills to this key.
            Only new failed runs are grouped automatically; old runs need an
            explicit backfill.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <label className="flex items-center gap-2 text-xs">
            <Checkbox
              checked={enabled}
              onCheckedChange={(checked) => setEnabled(checked === true)}
            />
            Enabled
          </label>
          <div className="grid gap-1">
            <Label htmlFor="fg-base-url" className="text-xs">Base URL</Label>
            <Input
              id="fg-base-url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="fg-key" className="text-xs">
              API key{settings?.has_key ? " (configured; leave blank to keep)" : ""}
            </Label>
            <Input
              id="fg-key"
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder={settings?.has_key ? "••••••••" : "sk-or-…"}
              className="h-8 text-xs"
            />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="fg-summary-model" className="text-xs">Summary and naming model</Label>
            <Input
              id="fg-summary-model"
              value={summaryModel}
              onChange={(event) => setSummaryModel(event.target.value)}
              placeholder={settings?.summary_model}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="fg-embedding-model" className="text-xs">Embedding model</Label>
            <Input
              id="fg-embedding-model"
              value={embeddingModel}
              onChange={(event) => setEmbeddingModel(event.target.value)}
              placeholder="none"
              className="h-8 font-mono text-xs"
            />
            <p className="text-xs text-muted-foreground">
              Leave empty for a provider without embeddings, such as Anthropic: the
              summary model then groups the runs itself.
            </p>
          </div>
          <div className="grid gap-1">
            <Label htmlFor="fg-window" className="text-xs">Window (days)</Label>
            <Input
              id="fg-window"
              inputMode="numeric"
              value={windowDays}
              onChange={(event) => setWindowDays(event.target.value)}
              placeholder="every run"
              className="h-8 font-mono text-xs"
            />
            <p className="text-xs text-muted-foreground">
              Runs older than this leave the map and are not grouped. Empty keeps every run.
            </p>
          </div>
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          <Button variant="default" type="button" onClick={save} disabled={saving}>
            {saving ? "Saving…" : "Save Connection"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function windowText(settings: FailureGroupingSettings | null): string {
  return settings?.window_days ? String(settings.window_days) : "";
}
