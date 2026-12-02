// Audit log shared by the demo's systems, so a scenario can show what each one recorded.

export interface AuditRecord {
  system: string;
  /** Who the system believes acted. */
  who: string;
  action: string;
  outcome: "allowed" | "refused";
}

export class AuditLog {
  readonly records: AuditRecord[] = [];

  record(entry: AuditRecord): void {
    this.records.push(entry);
  }

  of(system: string): AuditRecord[] {
    return this.records.filter((r) => r.system === system);
  }
}
