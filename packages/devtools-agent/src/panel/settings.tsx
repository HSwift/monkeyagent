import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, LoaderCircle } from 'lucide-react';
import { Modal, Button } from '../components/ui';
import type { ModelSettings } from '../protocol/types';
import type { ControllerClient } from '../protocol/client';
import { contextBudget, DEFAULT_COMPACT_THRESHOLD, DEFAULT_SETTINGS } from '../model/settings';

export function Settings({
  open,
  onOpenChange,
  client,
  saved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  client: ControllerClient;
  saved: (settings: ModelSettings) => void;
}) {
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [checked, setChecked] = useState(false);
  const [lookup, setLookup] = useState<'idle' | 'loading' | 'missing' | 'failed'>('idle');
  const lookupVersion = useRef(0);
  const budget = contextBudget(settings);
  const detect = useCallback(
    async (draft: ModelSettings) => {
      const version = ++lookupVersion.current;
      setLookup('loading');
      try {
        const size = await client.call<number | null>('settings.contextWindow', draft);
        if (version !== lookupVersion.current) return;
        setSettings((current) => ({ ...current, reportedContextWindow: size ?? undefined }));
        setLookup(size === null ? 'missing' : 'idle');
      } catch {
        if (version === lookupVersion.current) setLookup('failed');
      }
    },
    [client],
  );
  useEffect(() => {
    let active = true;
    if (open) {
      setError('');
      setChecked(false);
      setLookup('idle');
      client
        .call<ModelSettings>('settings.get')
        .then((stored) => {
          if (!active) return;
          setSettings(stored);
          if (stored.model && !stored.reportedContextWindow) void detect(stored);
        })
        .catch((error) => {
          if (active) setError(error.message);
        });
    }
    return () => {
      active = false;
      lookupVersion.current++;
    };
  }, [open, client, detect]);
  function change<K extends keyof ModelSettings>(key: K, value: ModelSettings[K]) {
    const modelChanged = key === 'baseURL' || key === 'model' || key === 'provider';
    const connectionChanged = modelChanged || key === 'apiKey';
    if (connectionChanged) {
      lookupVersion.current++;
      setLookup('idle');
    }
    setSettings((current) => ({
      ...current,
      ...(connectionChanged && { reportedContextWindow: undefined }),
      ...(modelChanged && { contextWindowOverride: undefined }),
      [key]: value,
    }));
    setChecked(false);
  }
  async function save() {
    setBusy(true);
    setError('');
    try {
      await client.call('settings.save', settings);
      saved(settings);
      onOpenChange(false);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function check() {
    setBusy(true);
    setError('');
    setChecked(false);
    try {
      await client.call('settings.check', settings);
      setChecked(true);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Model and preferences"
      description="Configure a Chat Completions compatible endpoint. Requests are sent directly by the extension."
      sheet
    >
      <form
        className="settings-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label>
          Service type
          <select
            value={settings.provider}
            onChange={(event) =>
              change('provider', event.target.value as ModelSettings['provider'])
            }
          >
            <option value="openai-compatible">OpenAI compatible</option>
          </select>
        </label>
        <label>
          API Base URL
          <input
            value={settings.baseURL}
            onChange={(event) => change('baseURL', event.target.value)}
            placeholder="https://your-provider.example/v1"
            required
            type="url"
          />
        </label>
        <label>
          Model name
          <input
            value={settings.model}
            onChange={(event) => change('model', event.target.value)}
            placeholder="Enter the model ID from your provider"
            required
          />
        </label>
        <label>
          API Key
          <input
            type="password"
            autoComplete="off"
            value={settings.apiKey}
            onChange={(event) => change('apiKey', event.target.value)}
            placeholder="Stored locally in this extension"
          />
        </label>
        <div className="context-window-field">
          <label htmlFor="context-window">Context window (tokens)</label>
          <div className="context-window-input">
            <input
              id="context-window"
              type="number"
              min="1"
              step="1"
              value={settings.contextWindowOverride ?? ''}
              placeholder={settings.reportedContextWindow?.toString() ?? 'Enter token count'}
              aria-describedby="context-window-report"
              onChange={(event) =>
                change(
                  'contextWindowOverride',
                  event.target.value === '' ? undefined : event.target.valueAsNumber,
                )
              }
            />
            <Button
              disabled={lookup === 'loading' || !settings.model.trim() || !settings.baseURL}
              onClick={() => void detect(settings)}
            >
              {lookup === 'loading' ? 'Detecting…' : 'Detect'}
            </Button>
          </div>
          <div id="context-window-report" className="muted small" aria-live="polite">
            {settings.reportedContextWindow
              ? `Provider reported ${settings.reportedContextWindow.toLocaleString()} tokens. Leave blank to use this value.`
              : lookup === 'missing'
                ? 'Provider did not report a context window. You can enter it manually.'
                : 'Detect the window from the provider or enter it manually.'}
            {lookup === 'failed' && ' Model metadata lookup failed.'}
          </div>
        </div>
        <label>
          Auto-compact threshold (tokens)
          <input
            type="number"
            min="0"
            step="1"
            required
            value={settings.autoCompactTokenLimit ?? ''}
            onChange={(event) =>
              change(
                'autoCompactTokenLimit',
                event.target.value === '' ? undefined : event.target.valueAsNumber,
              )
            }
          />
          <span className="muted small">
            {budget.autoCompactTokenLimit <
            (settings.autoCompactTokenLimit ?? DEFAULT_COMPACT_THRESHOLD)
              ? `The context window caps this threshold at ${budget.autoCompactTokenLimit.toLocaleString()} tokens.`
              : 'Estimated input budget. Default 64000. Set to 0 to disable.'}{' '}
            Leave room for replies and summarization.
          </span>
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={settings.supportsImages}
            onChange={(event) => change('supportsImages', event.target.checked)}
          />
          Model supports images and page screenshots
        </label>
        <label>
          Theme
          <select
            value={settings.theme}
            onChange={(event) => change('theme', event.target.value as ModelSettings['theme'])}
          >
            <option value="system">Use DevTools theme</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>
        <p className="muted small">
          Your key is kept out of workspace files, prompts, and Monkey settings exports. Checking
          the connection sends a short request to this endpoint.
        </p>
        {error && (
          <div className="error-banner" role="alert">
            {error}
          </div>
        )}
        {checked && (
          <div className="success-text">
            <Check size={14} />
            Connection successful
          </div>
        )}
        <div className="form-actions">
          <Button onClick={() => void check()} disabled={busy}>
            {busy && <LoaderCircle size={14} className="spin" />}Check connection
          </Button>
          <Button type="submit" variant="primary" disabled={busy}>
            Save settings
          </Button>
        </div>
      </form>
    </Modal>
  );
}
