import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";
import { EMPTY_STORED_BANK_IDENTIFICATION } from "@/lib/bank/types";

// Plain object factory (no server-only import — this is a component-test
// fixture, not a service call) used by every components/office/applicant-*-section
// component test. Reduces duplicating this 40+ field object across each
// of those files. Every field is a realistic, valid value by default;
// tests override only the specific field(s) they need to exercise.
export function buildOfficeApplicantDetail(overrides: Partial<OfficeApplicantDetail> = {}): OfficeApplicantDetail {
  return {
    applicantId: "11111111-1111-1111-1111-111111111111",
    status: "in_progress",
    currentStep: 3,
    lastActivityAt: "2026-08-01T14:30:00Z",
    createdAt: "2026-07-01T00:00:00Z",
    submittedAt: null,
    completedAt: null,

    firstName: "Anna",
    lastName: "Muster",
    dateOfBirth: "1990-05-15",
    placeOfBirth: "Berlin",
    countryOfBirth: "Deutschland",
    nationality: "Deutschland",
    salutation: "Frau",
    gender: "Weiblich",
    maritalStatus: "Ledig",

    email: "anna@example.invalid",
    contactPhone: "+49 151 23456789",
    street: "Musterstraße",
    houseNumber: "12a",
    addressAddition: null,
    postalCode: "10115",
    city: "Berlin",
    country: "Deutschland",

    currentStatus: "employed",
    otherCurrentStatus: null,
    preferredEmploymentType: "full_time",
    desiredStartDate: "2027-01-01",
    weeklyHours: "40",
    employmentPriority: "primary",
    hasSecondaryEmployment: false,
    secondaryEmploymentConfirmedAt: "2026-11-05T09:00:00+00:00",
    secondaryEmploymentType: null,
    secondaryEmploymentOther: null,
    secondaryEmployerName: null,
    apprenticeshipCompanyName: null,
    currentEmployerName: "Muster GmbH",
    currentEmploymentType: "full_time",
    hadTempAgencyEmployment18m: false,
    priorAgencyEmployerName: null,
    priorAgencyFrom: null,
    priorAgencyTo: null,
    priorAgencyClientName: null,
    hadShortTermEmploymentThisYear: false,
    shortTermEmploymentDays: null,
    shortTermEmploymentYear: 2026,

    accountHolder: "Anna Muster",
    iban: "DE89370400440532013000",
    bankIdentification: EMPTY_STORED_BANK_IDENTIFICATION,
    taxId: "12345678901",
    taxIdProvidedToOtherEmployer: false,
    socialSecurityNumber: "65170839J003",

    insuranceType: "gesetzlich",
    insuranceStatus: "self",
    providerName: "AOK",
    isEuCitizen: true,
    residencePermitValidUntil: null,
    workPermitValidUntil: null,

    informationCorrect: false,
    privacyNoticeAcknowledged: false,
    documentAuthenticityConfirmed: false,
    privacyNoticeVersion: null,
    declarationsConfirmedAt: null,

    documents: [],

    ...overrides,
  };
}
