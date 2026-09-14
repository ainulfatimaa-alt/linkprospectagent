import { useState } from 'react';
import { Panel } from '../layout/Panel';
import { Alert } from '../feedback/Alert';
import { getApi, unwrap, errorMessage, ApiError } from '../../api/client';
import type { CsvImportSummary } from '../../../shared/types/prospect';

interface ImportCsvPanelProps {
  onImported: (summary: CsvImportSummary) => void;
  onClose: () => void;
}

const MAX_BYTES = 5_000_000;

/**
 * The file is read here with the browser File API and its TEXT is sent over
 * IPC. The main process never receives a path and never opens user files.
 */
export function ImportCsvPanel({ onImported, onClose }: ImportCsvPanelProps): JSX.Element {
  const [fileName, setFileName] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; details?: string[] } | null>(null);
  const [summary, setSummary] = useState<CsvImportSummary | null>(null);

  const pick = (file: File | undefined): void => {
    setError(null);
    setSummary(null);
    if (!file) return;
    if (file.size > MAX_BYTES) {
      setError({ message: 'CSV files over 5 MB are not supported.' });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setText(typeof reader.result === 'string' ? reader.result : null);
      setFileName(file.name);
    };
    reader.onerror = () => setError({ message: 'The file could not be read.' });
    reader.readAsText(file);
  };

  const run = async (): Promise<void> => {
    if (!text) return;
    setBusy(true);
    setError(null);
    try {
      const result = await unwrap(getApi().prospects.importCsv({ csvText: text, fileName: fileName ?? undefined }));
      setSummary(result);
      onImported(result);
    } catch (err) {
      setError({ message: errorMessage(err), details: err instanceof ApiError ? err.details : undefined });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="Import prospects from CSV" hint="Recognised columns: linkedinProfileUrl (required), firstName, lastName, fullName, companyName, jobTitle, industry, location, notes. Other columns are ignored.">
      {error && <Alert kind="error" message={error.message} details={error.details} />}
      <div className="btn-row">
        <input id="csv-file" type="file" accept=".csv,text/csv" onChange={(e) => pick(e.target.files?.[0])} disabled={busy} />
        <button className="btn primary" onClick={() => void run()} disabled={busy || !text}>
          {busy ? 'Importing…' : 'Import'}
        </button>
        <button className="btn" onClick={onClose} disabled={busy}>
          Close
        </button>
      </div>
      {fileName && !summary && <div className="dim" style={{ marginTop: 8 }}>Ready to import {fileName}.</div>}
      {summary && (
        <div style={{ marginTop: 12 }}>
          <Alert
            kind={summary.imported > 0 ? 'success' : 'warning'}
            message={`${summary.imported} imported, ${summary.duplicates} duplicate(s) skipped, ${summary.invalid} invalid row(s) skipped (of ${summary.rows}).`}
          />
          {summary.errors.length > 0 && (
            <div className="table-wrap" style={{ marginTop: 10, maxHeight: 220, overflowY: 'auto' }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Line</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.errors.map((e) => (
                    <tr key={`${e.line}-${e.reason}`}>
                      <td className="mono">{e.line}</td>
                      <td>{e.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}
