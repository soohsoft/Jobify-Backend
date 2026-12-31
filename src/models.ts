// Type mirrors of src/models.rs. Deliberately permissive: documents are stored as the exact
// JSON the Rust structs serialised (snake_case keys, `_id`), so every shape is a record of
// arbitrary fields that must stay wire-compatible.
//
// Fields are snake_case exactly like the Rust serde names.

export type Doc = Record<string, any>;

export type JobDoc = Doc & { _id: string };
export type JobInput = Doc;
export type SourceSelectors = Doc;
export type SourceConfig = Doc & { _id?: string };
export type MatchProfile = Doc;
export type MatchAreas = Doc;
export type MatchProfileRequest = Doc;
export type AlertPrefs = Doc;
export type EducationEntry = Doc;
export type CompanyProfile = Doc;
export type UserDoc = Doc & { _id: string };
export type SavedJobDoc = Doc & { _id: string };
export type EmailOtpDoc = Doc & { _id: string };
export type DiscordLinkDoc = Doc & { _id: string };
export type LinkTokenDoc = Doc & { _id: string };
export type SubscriptionDoc = Doc & { _id: string };
export type WalletDoc = Doc & { _id: string };
export type WalletTxnDoc = Doc & { _id: string };
export type PaymentDoc = Doc & { _id: string };
export type CreditDoc = Doc;
export type AssistantUsageDoc = Doc & { _id: string };
export type AssistantQueryRequest = Doc;
export type DiscordAssistantQueryRequest = Doc;
export type CreditTopupRequest = Doc;
export type NotificationDoc = Doc & { _id: string };
export type RegisterRequest = Doc;
export type LoginRequest = Doc;
export type VerifyEmailRequest = Doc;
export type ResendOtpRequest = Doc;
export type ForgotPasswordRequest = Doc;
export type ResetPasswordRequest = Doc;
export type UpdateProfileRequest = Doc;
export type DiscordUserRequest = Doc;
export type DiscordProfileRequest = Doc;
export type LinkTokenRequest = Doc;
export type DiscordCompanyRequest = Doc;
export type DiscordAlertsRequest = Doc;
export type MagicLinkRequest = Doc;
export type CompanyRequest = Doc;
export type UserResponse = Doc;
export type FeedScope = 'job' | 'tender' | 'all';
