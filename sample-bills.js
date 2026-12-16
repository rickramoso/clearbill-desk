/**
 * sample-bills.js: Fictional medical statements for demo and testing.
 * Includes duplicate CPT codes, NCCI unbundling, arithmetic errors,
 * and high markups, plus fictional patient fields for the sly_data firewall.
 */

export const SAMPLE_BILLS = {
  er_chest_pain: {
    id: "er_chest_pain",
    label: "ER chest pain ($8,420)",
    providerName: "Harborview Regional Medical Center",
    facilityType: "Hospital Emergency Department",
    serviceDate: "2026-11-18",
    privatePatient: {
      patient_name: "Elena Vance",
      dob: "1986-04-12",
      member_id: "BCBS-88492011",
      account_number: "HV-2026-994102",
      email: "elena.vance@example.org",
      phone: "555-234-8910",
      locale: "en-US",
      currency: "USD"
    },
    items: [
      { cpt: "99284", description: "Emergency Dept Visit, Moderate-High Severity (Level 4)", qty: 1, unitPrice: 3450, billed: 3450, serviceDate: "2026-11-18" },
      { cpt: "70450", description: "CT Head/Brain without Contrast", qty: 1, unitPrice: 2680, billed: 2680, serviceDate: "2026-11-18" },
      { cpt: "71046", description: "Chest X-Ray, 2 Views", qty: 1, unitPrice: 640, billed: 640, serviceDate: "2026-11-18" },
      { cpt: "93000", description: "Electrocardiogram (ECG/EKG), Complete", qty: 1, unitPrice: 410, billed: 410, serviceDate: "2026-11-18" },
      { cpt: "93000", description: "Electrocardiogram (ECG/EKG), Complete (Duplicate Entry)", qty: 1, unitPrice: 410, billed: 410, serviceDate: "2026-11-18" },
      { cpt: "80053", description: "Comprehensive Metabolic Panel (CMP)", qty: 1, unitPrice: 385, billed: 385, serviceDate: "2026-11-18" },
      { cpt: "85025", description: "Complete Blood Count (CBC) with Differential", qty: 1, unitPrice: 260, billed: 260, serviceDate: "2026-11-18" },
      { cpt: "36415", description: "Routine Venipuncture (Unbundled Blood Draw)", qty: 1, unitPrice: 185, billed: 185, serviceDate: "2026-11-18" }
    ]
  },
  outpatient_mri: {
    id: "outpatient_mri",
    label: "Knee MRI and ortho ($4,185)",
    providerName: "Summit Diagnostics & Orthopedic Pavilion",
    facilityType: "Hospital Outpatient Imaging",
    serviceDate: "2026-11-29",
    privatePatient: {
      patient_name: "Marcus Delgado",
      dob: "1991-09-03",
      member_id: "AET-44102938",
      account_number: "SD-2026-31044",
      email: "m.delgado@example.org",
      phone: "555-871-4420",
      locale: "en-US",
      currency: "USD"
    },
    items: [
      { cpt: "73721", description: "MRI Lower Extremity Joint (Knee) w/o Contrast", qty: 1, unitPrice: 2490, billed: 2490, serviceDate: "2026-11-29" },
      { cpt: "99214", description: "Established Outpatient Office Visit (30-39 min)", qty: 1, unitPrice: 545, billed: 545, serviceDate: "2026-11-29" },
      { cpt: "73562", description: "Knee X-Ray, 3 Views", qty: 1, unitPrice: 480, billed: 480, serviceDate: "2026-11-29" },
      { cpt: "73562", description: "Knee X-Ray, 3 Views (Duplicate Charge)", qty: 1, unitPrice: 480, billed: 480, serviceDate: "2026-11-29" },
      { cpt: "96374", description: "Therapeutic IV Push, Single Initial Drug", qty: 1, unitPrice: 190, billed: 190, serviceDate: "2026-11-29" }
    ]
  },
  urgent_care_labs: {
    id: "urgent_care_labs",
    label: "Urgent care and labs ($1,940)",
    providerName: "MetroCare Urgent Clinic",
    facilityType: "Urgent Care Clinic",
    serviceDate: "2026-12-04",
    privatePatient: {
      patient_name: "Sofia Park",
      dob: "1994-02-19",
      member_id: "UHC-77120394",
      account_number: "MC-2026-8812",
      email: "sofia.park@example.org",
      phone: "555-402-1198",
      locale: "en-US",
      currency: "USD"
    },
    items: [
      { cpt: "99204", description: "New Patient Office/Urgent Visit, Moderate Complexity", qty: 1, unitPrice: 680, billed: 680, serviceDate: "2026-12-04" },
      { cpt: "87880", description: "Rapid Strep Antigen Test", qty: 2, unitPrice: 145, billed: 580, serviceDate: "2026-12-04" },
      { cpt: "85025", description: "Complete Blood Count (CBC) with Differential", qty: 1, unitPrice: 310, billed: 310, serviceDate: "2026-12-04" },
      { cpt: "36415", description: "Routine Venipuncture (Unbundled Blood Draw)", qty: 1, unitPrice: 160, billed: 160, serviceDate: "2026-12-04" },
      { cpt: "96372", description: "Therapeutic Intramuscular Injection", qty: 1, unitPrice: 210, billed: 210, serviceDate: "2026-12-04" }
    ]
  },
  ambulance_er_hcpcs: {
    id: "ambulance_er_hcpcs",
    label: "Ambulance + ER + IV ($10,945)",
    providerName: "Bayview Trauma & Emergency Center",
    facilityType: "Hospital Emergency Department & Ambulance",
    serviceDate: "2026-12-09",
    privatePatient: {
      patient_name: "Devon Patel",
      dob: "1983-07-24",
      member_id: "CIG-66320194",
      account_number: "BT-2026-71845",
      email: "devon.patel@example.org",
      phone: "555-714-3092",
      locale: "en-US",
      currency: "USD"
    },
    items: [
      { cpt: "A0427", description: "Emergency Ground Ambulance, ALS Level 1 (HCPCS)", qty: 1, unitPrice: 2850, billed: 2850, serviceDate: "2026-12-09" },
      { cpt: "99285", description: "Emergency Dept Visit, High Severity (Level 5)", qty: 1, unitPrice: 4480, billed: 4480, serviceDate: "2026-12-09" },
      { cpt: "74177", description: "CT Abdomen & Pelvis with Contrast", qty: 1, unitPrice: 2150, billed: 2150, serviceDate: "2026-12-09" },
      { cpt: "80053", description: "Comprehensive Metabolic Panel (CMP)", qty: 1, unitPrice: 360, billed: 360, serviceDate: "2026-12-09" },
      { cpt: "80048", description: "Basic Metabolic Panel (Unbundled Subset of CMP)", qty: 1, unitPrice: 245, billed: 245, serviceDate: "2026-12-09" },
      { cpt: "94760", description: "Pulse Oximetry Reading (Bundled in ED Visit)", qty: 1, unitPrice: 120, billed: 120, serviceDate: "2026-12-09" },
      { cpt: "J2405", description: "Ondansetron (Zofran) IV Injection (HCPCS)", qty: 2, unitPrice: 195, billed: 390, serviceDate: "2026-12-09" },
      { cpt: "J7030", description: "Normal Saline IV Bag 1000 mL (HCPCS)", qty: 1, unitPrice: 350, billed: 350, serviceDate: "2026-12-09" }
    ]
  }
};
