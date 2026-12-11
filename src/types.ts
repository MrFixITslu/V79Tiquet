export type JobStatus =
  | "request"
  | "estimation"
  | "in-progress"
  | "review"
  | "invoiced"
  | "completed"
  | "paid"
  | "cancelled";

export const COLUMNS: { id: JobStatus; label: string; color: string }[] = [
  {
    id: "request",
    label: "Incoming Request",
    color: "bg-blue-100 text-blue-700",
  },
  {
    id: "estimation",
    label: "Estimation",
    color: "bg-yellow-100 text-yellow-700",
  },
  {
    id: "in-progress",
    label: "In Progress",
    color: "bg-purple-100 text-purple-700",
  },
  { id: "review", label: "Review", color: "bg-orange-100 text-orange-700" },
  { id: "invoiced", label: "Invoiced", color: "bg-indigo-100 text-indigo-700" },
  { id: "completed", label: "Completed", color: "bg-green-100 text-green-700" },
  { id: "paid", label: "Paid", color: "bg-emerald-100 text-emerald-700" },
  { id: "cancelled", label: "Cancelled (Archive)", color: "bg-slate-100 text-slate-600" },
];

export interface ActivityLogEntry {
  id: string;
  action: string;
  timestamp: string;
  user: string;
}

export interface JobNote {
  id: string;
  text: string;
  timestamp: string;
  user: string;
}

export type WorkerType = "salary" | "hourly" | "bi-weekly";

export interface TimeCard {
  id: string;
  date: string;
  clockIn: string;
  clockOut: string;
  hoursWorked: number;
}

export interface Employee {
  id: string;
  name: string;
  role: string;
  salary: number;
  hourlyRate?: number;
  hoursWorked?: number;
  workerType: WorkerType;
  paymentMethod: "Bank Transfer" | "Check" | "PayPal";
  status: "active" | "inactive";
  isCheckedIn?: boolean;
  lastCheckIn?: string;
  timeCards?: TimeCard[];
}

export interface PayrollRecord {
  id: string;
  employeeId: string;
  employeeName: string;
  amount: number;
  date: string;
  status: "pending" | "paid";
}

export interface PaymentRecord {
  id: string;
  jobId: string;
  amount: number;
  method: "cash" | "bank_transfer" | "card_external" | "cheque" | "other";
  reference?: string | null;
  note?: string | null;
  receivedAt: string;
  recordedAt: string;
  recordedBy?: string | null;
  status: "recorded" | "voided";
}

export interface Client {
  id: string;
  name: string;
  company: string;
  email: string;
  phone: string;
  address: string;
  notes?: string | null;
  createdAt: string;
  industryId?: string | null;
  newsletterOptIn?: number; // 0 or 1 — stored as SQLite INTEGER
  newsletterOptedInAt?: string | null;
  // Set when this client originated from an external intake (currently
  // just "website" — the website2026 contact form) rather than being
  // entered directly by staff. Null/undefined for normal staff-created clients.
  leadSource?: string | null;
  // 'New' when first captured; staff can change this once they've
  // reviewed/actioned the lead. Only meaningful when leadSource is set.
  leadStatus?: string | null;
  // Only present on the response right after creation (see POST
  // /api/clients) — not a persisted field, just how the server reports
  // whether the welcome email actually went out.
  welcomeEmail?: { sent: boolean; skipped: boolean; error: string | null } | null;
}

export interface Industry {
  id: string;
  name: string;
}

export type EmailTemplateType = "welcome" | "newsletter";

export interface EmailTemplate {
  type: EmailTemplateType;
  subject: string;
  body: string;
  updatedAt: string;
}

export interface NewsletterSend {
  id: string;
  industryId: string | null;
  subject: string;
  recipientCount: number;
  sentAt: string;
  sentBy: string | null;
}

export interface Job {
  id: string;
  title: string;
  client: string; // Keeping for backward compatibility or display name
  clientId?: string; // Link to Client entity
  clientEmail?: string | null;
  description: string;
  status: JobStatus;
  createdAt: string;
  dueDate?: string;
  amount?: number;
  priority: "low" | "medium" | "high";
  invoiceNotes?: string;
  depositPolicy?:'review_pending'|'twenty_percent'|'waived'|null;
  cancellationReason?: string | null;
  cancelledAt?: string | null;
  cancelledBy?: string | null;
  invoiceIssuedAt?: string | null;
  invoiceSentAt?: string | null;
  invoiceSentTo?: string | null;
  intakeEventId?: string | null;
  marketingEnquiryReference?: string;
  marketingHandoffStatus?: "manual-unverified";
  websiteAckStatus?: "queued" | "sending" | "failed" | "not_sent" | "requires_review" | "sent" | null;
  websiteAckSentAt?: string | null;
  websiteAckAttempts?: number;
  contactOutcome?: "confirmed" | "callback" | "declined" | null;
  contactNotes?: string | null;
  contactAt?: string | null;
  contactBy?: string | null;
  crmSyncStatus?: "pending" | "failed" | "synced" | null;
  crmLeadId?: string | null;
  crmCustomerId?: string | null;
  assignedTo?: string;
  tags?: string[];
  activityLog?: ActivityLogEntry[];
  notes?: JobNote[];
}

export type PagePermission =
  | "dashboard"
  | "jobs"
  | "payroll"
  | "invoices"
  | "users"
  | "files"
  | "new-request"
  | "clients";

export interface AppUser {
  id: string;
  name: string;
  email: string;
  role: string;
  permissions: PagePermission[];
}

export interface BusinessSettings {
  name: string;
  address: string;
  email: string;
  phone: string;
  logoUrl: string;
  website: string;
  paymentTerms: string;
  invoiceCopyEmail?: string | null;
  currency: string;
  taxRate: number;
}

export interface Business {
  id: string;
  hubManaged?: boolean;
  name: string;
  ownerEmail: string;
  invitedUsers?: string[];
  settings: BusinessSettings;
}

export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  role: string;
  permissions?: PagePermission[];
  photoUrl?: string;
  provider: "google" | "apple" | "email" | "v79-hub";
}

export interface FileItem {
  id: string;
  name: string;
  size: number;
  type: string;
  uploadedAt: string;
  uploadedBy: string;
  jobId?: string;
}
