// MALWARE SCANNING INTERFACE. No real scanning service exists in this environment, so NOTHING here claims a file was scanned unless
// a scanner actually said so. The default `NotConfiguredScanner` returns `not_configured`; the UI labels that "Not malware-scanned".
// `TestDoubleScanner` exists ONLY so the quarantine states can be exercised in tests; its engine name says so, and it is never wired
// into a demo or production path.
import type { DocType } from './types.ts';

export type ScanOutcome = { status: 'clean' | 'infected' | 'failed' | 'not_configured'; engine: string; detail?: string };
export interface MalwareScanner { readonly engine: string; scan(bytes: Buffer, meta: { sha256: string; type: DocType }): Promise<ScanOutcome> }

export class NotConfiguredScanner implements MalwareScanner {
  readonly engine = 'none';
  async scan(): Promise<ScanOutcome> { return { status: 'not_configured', engine: this.engine, detail: 'no malware scanning service is configured' }; }
}
/** The industry-standard, harmless EICAR antivirus test string. */
export const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
export class TestDoubleScanner implements MalwareScanner {
  readonly engine = 'test-double (NOT a real malware scanner)';
  private mode: 'clean' | 'fail' | 'throw';
  constructor(mode: 'clean' | 'fail' | 'throw' = 'clean') { this.mode = mode; }
  async scan(bytes: Buffer): Promise<ScanOutcome> {
    if (this.mode === 'throw') throw new Error('scanner unreachable');
    if (this.mode === 'fail') return { status: 'failed', engine: this.engine, detail: 'scan timed out' };
    return bytes.includes(Buffer.from(EICAR)) ? { status: 'infected', engine: this.engine, detail: 'EICAR test signature' } : { status: 'clean', engine: this.engine };
  }
}
