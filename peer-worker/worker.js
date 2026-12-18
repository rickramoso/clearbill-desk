/**
 * FairCare Reference Peer: Independent cross-origin agentic site and public read-only MCP server.
 * Conforms to Open Agentic Web MVP Profile 0.3 (Cognizant AI Lab).
 *
 * Deployed on Cloudflare Workers at:
 *   https://faircare-reference-peer.ricardoramos3110.workers.dev
 *
 * Serves:
 *   - /                                 Standalone human-facing searchable tariff & MCP test site
 *   - /agent-manifest.json              OAW MVP 0.3 manifest (CORS *)
 *   - /faircare_tariff.network.json     Resolved Neuro SAN HOCON-JSON multi-agent network (CORS *)
 *   - /links.json                       Peer-network link map (CORS *)
 *   - /.well-known/nsdeploy.json        Discovery metadata
 *   - /.well-known/nsdeploy-agent.json  Agent MCP facade metadata
 *   - /.well-known/agent-card.json      A2A Agent Card
 *   - /bridge/action-bridge.html        Cross-origin read-only action bridge
 *   - /tariff-data.json                 Public CPT/HCPCS reference rates, regions & NCCI rules
 *   - POST /mcp                         Public CORS-enabled JSON-RPC 2.0 Read-Only MCP Server
 */

const PEER_ORIGIN = "https://faircare-reference-peer.ricardoramos3110.workers.dev";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept",
  "Cache-Control": "public, max-age=60",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer"
};

const MAX_MCP_BODY_BYTES = 32768;
const MAX_CODES_PER_REQUEST = 100;
const BILLING_CODE_RE = /^(?:\d{5}|[A-V]\d{4})$/;

const REGION_FACTORS = {
  national: { label: "US National Avg", factor: 1.0 },
  northeast: { label: "Northeast / High-Cost Metro", factor: 1.14 },
  west: { label: "West Coast", factor: 1.12 },
  midwest: { label: "Midwest", factor: 0.96 },
  south: { label: "South", factor: 0.94 }
};

/**
 * Public educational benchmark estimates inspired by CMS Medicare Physician Fee Schedule,
 * Clinical Lab Fee Schedule (CLFS), Ambulance Fee Schedule, and OPPS national averages (USD).
 * Plain generic descriptions written specifically for educational reference (no proprietary AMA text).
 */
const CPT_RATES = {
  // Emergency Department & Critical Care (6)
  "99281": { name: "Emergency Dept Visit, Minor (Level 1)", medicareRate: 115, fairRate: 185, category: "Emergency" },
  "99282": { name: "Emergency Dept Visit, Low-Moderate (Level 2)", medicareRate: 195, fairRate: 310, category: "Emergency" },
  "99283": { name: "Emergency Dept Visit, Moderate (Level 3)", medicareRate: 325, fairRate: 520, category: "Emergency" },
  "99284": { name: "Emergency Dept Visit, Moderate-High (Level 4)", medicareRate: 485, fairRate: 780, category: "Emergency" },
  "99285": { name: "Emergency Dept Visit, High Severity (Level 5)", medicareRate: 760, fairRate: 1220, category: "Emergency" },
  "99291": { name: "Critical Care Evaluation, First 30-74 Min", medicareRate: 280, fairRate: 495, category: "Emergency" },

  // Outpatient, Office, Urgent Care & Clinic Visits (16)
  "99202": { name: "New Patient Office Visit (15-29 min)", medicareRate: 75, fairRate: 125, category: "Outpatient" },
  "99203": { name: "New Patient Office/Urgent Visit (30-44 min)", medicareRate: 114, fairRate: 185, category: "Outpatient" },
  "99204": { name: "New Patient Office/Urgent Visit (45-59 min)", medicareRate: 169, fairRate: 265, category: "Outpatient" },
  "99205": { name: "New Patient Office Visit, High Complexity (60-74 min)", medicareRate: 224, fairRate: 355, category: "Outpatient" },
  "99211": { name: "Established Outpatient Nurse/Brief Visit", medicareRate: 24, fairRate: 45, category: "Outpatient" },
  "99212": { name: "Established Outpatient Visit (10-19 min)", medicareRate: 58, fairRate: 95, category: "Outpatient" },
  "99213": { name: "Established Outpatient Visit (20-29 min)", medicareRate: 92, fairRate: 145, category: "Outpatient" },
  "99214": { name: "Established Outpatient Visit (30-39 min)", medicareRate: 131, fairRate: 210, category: "Outpatient" },
  "99215": { name: "Established Outpatient Visit, High Complexity (40-54 min)", medicareRate: 184, fairRate: 295, category: "Outpatient" },
  "99242": { name: "Outpatient Specialist Consultation, Straightforward", medicareRate: 98, fairRate: 165, category: "Outpatient" },
  "99243": { name: "Outpatient Specialist Consultation, Low Complexity", medicareRate: 132, fairRate: 220, category: "Outpatient" },
  "99244": { name: "Outpatient Specialist Consultation, Moderate Complexity", medicareRate: 196, fairRate: 325, category: "Outpatient" },
  "99245": { name: "Outpatient Specialist Consultation, High Complexity", medicareRate: 248, fairRate: 410, category: "Outpatient" },
  "99385": { name: "Preventive Physical Exam, New Adult (18-39 yrs)", medicareRate: 145, fairRate: 235, category: "Outpatient" },
  "99395": { name: "Preventive Physical Exam, Established Adult (18-39 yrs)", medicareRate: 128, fairRate: 205, category: "Outpatient" },
  "G0463": { name: "Hospital Outpatient Clinic Visit (HCPCS Facility Fee)", medicareRate: 126, fairRate: 215, category: "Outpatient" },

  // Hospital Inpatient & Observation (8)
  "99221": { name: "Initial Hospital Inpatient/Observation Care, Low", medicareRate: 105, fairRate: 185, category: "Inpatient" },
  "99222": { name: "Initial Hospital Inpatient/Observation Care, Moderate", medicareRate: 142, fairRate: 245, category: "Inpatient" },
  "99223": { name: "Initial Hospital Inpatient/Observation Care, High", medicareRate: 205, fairRate: 350, category: "Inpatient" },
  "99231": { name: "Subsequent Hospital Care, Low Complexity", medicareRate: 52, fairRate: 95, category: "Inpatient" },
  "99232": { name: "Subsequent Hospital Care, Moderate Complexity", medicareRate: 84, fairRate: 145, category: "Inpatient" },
  "99233": { name: "Subsequent Hospital Care, High Complexity", medicareRate: 124, fairRate: 210, category: "Inpatient" },
  "99238": { name: "Hospital Discharge Day Management (30 min or less)", medicareRate: 82, fairRate: 145, category: "Inpatient" },
  "99239": { name: "Hospital Discharge Day Management (more than 30 min)", medicareRate: 120, fairRate: 205, category: "Inpatient" },

  // Diagnostic Imaging: X-Ray, CT, MRI & Ultrasound (26)
  "70450": { name: "CT Head/Brain without Contrast", medicareRate: 295, fairRate: 480, category: "Imaging" },
  "70486": { name: "CT Maxillofacial/Sinuses without Contrast", medicareRate: 235, fairRate: 390, category: "Imaging" },
  "70551": { name: "MRI Brain without Contrast", medicareRate: 390, fairRate: 645, category: "Imaging" },
  "70553": { name: "MRI Brain without & with Contrast", medicareRate: 515, fairRate: 850, category: "Imaging" },
  "71045": { name: "Chest X-Ray, Single View", medicareRate: 46, fairRate: 85, category: "Imaging" },
  "71046": { name: "Chest X-Ray, 2 Views", medicareRate: 78, fairRate: 135, category: "Imaging" },
  "71250": { name: "CT Chest without Contrast", medicareRate: 265, fairRate: 440, category: "Imaging" },
  "71260": { name: "CT Chest with Contrast", medicareRate: 325, fairRate: 535, category: "Imaging" },
  "71275": { name: "CT Angiography Chest (Pulmonary Embolism Study)", medicareRate: 420, fairRate: 695, category: "Imaging" },
  "72100": { name: "Lumbar Spine X-Ray, 2-3 Views", medicareRate: 58, fairRate: 105, category: "Imaging" },
  "72141": { name: "MRI Cervical Spine without Contrast", medicareRate: 395, fairRate: 650, category: "Imaging" },
  "72148": { name: "MRI Lumbar Spine without Contrast", medicareRate: 410, fairRate: 680, category: "Imaging" },
  "73030": { name: "Shoulder X-Ray, 2+ Views", medicareRate: 52, fairRate: 95, category: "Imaging" },
  "73110": { name: "Wrist X-Ray, 3+ Views", medicareRate: 55, fairRate: 100, category: "Imaging" },
  "73560": { name: "Knee X-Ray, 1-2 Views", medicareRate: 50, fairRate: 90, category: "Imaging" },
  "73562": { name: "Knee X-Ray, 3 Views", medicareRate: 68, fairRate: 120, category: "Imaging" },
  "73610": { name: "Ankle X-Ray, 3+ Views", medicareRate: 54, fairRate: 98, category: "Imaging" },
  "73721": { name: "MRI Lower Extremity Joint (Knee) w/o Contrast", medicareRate: 385, fairRate: 620, category: "Imaging" },
  "74176": { name: "CT Abdomen & Pelvis without Contrast", medicareRate: 345, fairRate: 575, category: "Imaging" },
  "74177": { name: "CT Abdomen & Pelvis with Contrast", medicareRate: 445, fairRate: 735, category: "Imaging" },
  "74178": { name: "CT Abdomen & Pelvis without & with Contrast", medicareRate: 520, fairRate: 860, category: "Imaging" },
  "76700": { name: "Abdominal Ultrasound, Complete", medicareRate: 142, fairRate: 245, category: "Imaging" },
  "76705": { name: "Abdominal Ultrasound, Limited (Single Organ)", medicareRate: 108, fairRate: 185, category: "Imaging" },
  "76805": { name: "Obstetric Ultrasound, Complete", medicareRate: 162, fairRate: 275, category: "Imaging" },
  "76856": { name: "Pelvic Ultrasound, Complete", medicareRate: 135, fairRate: 230, category: "Imaging" },
  "77067": { name: "Screening Mammography, Bilateral", medicareRate: 148, fairRate: 240, category: "Imaging" },

  // Cardiology & Pulmonology (9)
  "93000": { name: "Electrocardiogram (ECG/EKG), Complete", medicareRate: 42, fairRate: 85, category: "Cardiology" },
  "93005": { name: "Electrocardiogram (ECG/EKG), Tracing Only", medicareRate: 18, fairRate: 40, category: "Cardiology" },
  "93010": { name: "Electrocardiogram (ECG/EKG), Report/Interpretation Only", medicareRate: 14, fairRate: 32, category: "Cardiology" },
  "93015": { name: "Cardiovascular Stress Test, Complete", medicareRate: 165, fairRate: 290, category: "Cardiology" },
  "93224": { name: "External ECG Holter Monitor (up to 48 hrs)", medicareRate: 145, fairRate: 255, category: "Cardiology" },
  "93306": { name: "Transthoracic Echocardiogram (Echo), Complete w/ Doppler", medicareRate: 295, fairRate: 495, category: "Cardiology" },
  "94010": { name: "Spirometry Lung Function Test", medicareRate: 48, fairRate: 90, category: "Pulmonology" },
  "94640": { name: "Nebulizer Inhalation Breathing Treatment", medicareRate: 26, fairRate: 58, category: "Pulmonology" },
  "94760": { name: "Noninvasive Ear or Pulse Oximetry (Single Reading)", medicareRate: 4, fairRate: 12, category: "Pulmonology" },

  // Laboratory & Pathology (27)
  "36415": { name: "Routine Venipuncture (Blood Draw)", medicareRate: 3, fairRate: 15, category: "Laboratory" },
  "80048": { name: "Basic Metabolic Panel (BMP)", medicareRate: 11, fairRate: 35, category: "Laboratory" },
  "80050": { name: "General Health Blood Panel", medicareRate: 42, fairRate: 95, category: "Laboratory" },
  "80053": { name: "Comprehensive Metabolic Panel (CMP)", medicareRate: 19, fairRate: 55, category: "Laboratory" },
  "80061": { name: "Lipid / Cholesterol Panel", medicareRate: 16, fairRate: 45, category: "Laboratory" },
  "80076": { name: "Hepatic / Liver Function Panel", medicareRate: 12, fairRate: 36, category: "Laboratory" },
  "81001": { name: "Urinalysis, Automated with Microscopy", medicareRate: 8, fairRate: 28, category: "Laboratory" },
  "81002": { name: "Urinalysis, Non-Automated Dipstick w/o Microscopy", medicareRate: 5, fairRate: 18, category: "Laboratory" },
  "81003": { name: "Urinalysis, Automated Dipstick w/o Microscopy", medicareRate: 4, fairRate: 16, category: "Laboratory" },
  "82565": { name: "Blood Creatinine Assay", medicareRate: 7, fairRate: 22, category: "Laboratory" },
  "82947": { name: "Blood Glucose Quantitative Test", medicareRate: 6, fairRate: 20, category: "Laboratory" },
  "83036": { name: "Hemoglobin A1c (Glycated Hemoglobin)", medicareRate: 13, fairRate: 38, category: "Laboratory" },
  "84153": { name: "Prostate-Specific Antigen (PSA), Total", medicareRate: 22, fairRate: 55, category: "Laboratory" },
  "84439": { name: "Free Thyroxine (Free T4)", medicareRate: 12, fairRate: 35, category: "Laboratory" },
  "84443": { name: "Thyroid Stimulating Hormone (TSH)", medicareRate: 21, fairRate: 52, category: "Laboratory" },
  "84484": { name: "Cardiac Troponin Quantitative Assay", medicareRate: 18, fairRate: 48, category: "Laboratory" },
  "85025": { name: "Complete Blood Count (CBC) with Differential", medicareRate: 14, fairRate: 42, category: "Laboratory" },
  "85027": { name: "Complete Blood Count (CBC) without Differential", medicareRate: 10, fairRate: 30, category: "Laboratory" },
  "85610": { name: "Prothrombin Time (PT/INR)", medicareRate: 6, fairRate: 22, category: "Laboratory" },
  "86580": { name: "Tuberculosis Skin Test (PPD)", medicareRate: 11, fairRate: 30, category: "Laboratory" },
  "87086": { name: "Urine Bacterial Culture, Quantitative", medicareRate: 12, fairRate: 36, category: "Laboratory" },
  "87491": { name: "Chlamydia Amplified Probe Detection", medicareRate: 38, fairRate: 85, category: "Laboratory" },
  "87591": { name: "Gonorrhea Amplified Probe Detection", medicareRate: 38, fairRate: 85, category: "Laboratory" },
  "87635": { name: "SARS-CoV-2 (COVID-19) PCR Molecular Test", medicareRate: 51, fairRate: 105, category: "Laboratory" },
  "87804": { name: "Rapid Influenza Antigen Test", medicareRate: 22, fairRate: 48, category: "Laboratory" },
  "87880": { name: "Rapid Strep Antigen Test", medicareRate: 24, fairRate: 48, category: "Laboratory" },
  "88305": { name: "Surgical Pathology Tissue Exam (Level IV)", medicareRate: 92, fairRate: 185, category: "Laboratory" },

  // Infusion, Injections, Vaccines & HCPCS Medications (18)
  "96360": { name: "IV Hydration Infusion, Initial 31-60 Min", medicareRate: 78, fairRate: 145, category: "Infusion" },
  "96361": { name: "IV Hydration Infusion, Each Additional Hour", medicareRate: 26, fairRate: 55, category: "Infusion" },
  "96365": { name: "IV Infusion Therapy, First Hour", medicareRate: 92, fairRate: 165, category: "Infusion" },
  "96366": { name: "IV Infusion Therapy, Each Additional Hour", medicareRate: 31, fairRate: 62, category: "Infusion" },
  "96372": { name: "Therapeutic Intramuscular/Subcutaneous Injection", medicareRate: 26, fairRate: 55, category: "Infusion" },
  "96374": { name: "Therapeutic IV Push, Single Initial Drug", medicareRate: 64, fairRate: 115, category: "Infusion" },
  "96375": { name: "Therapeutic IV Push, Each Additional New Drug", medicareRate: 28, fairRate: 58, category: "Infusion" },
  "90471": { name: "Immunization Administration (First Vaccine)", medicareRate: 22, fairRate: 45, category: "Infusion" },
  "90686": { name: "Quadrivalent Influenza Vaccine (Preservative-Free)", medicareRate: 24, fairRate: 48, category: "Infusion" },
  "J0696": { name: "Ceftriaxone Sodium Antibiotic Injection, 250 mg (HCPCS)", medicareRate: 4, fairRate: 18, category: "Medications" },
  "J1100": { name: "Dexamethasone Sodium Phosphate Injection, 1 mg (HCPCS)", medicareRate: 2, fairRate: 12, category: "Medications" },
  "J1885": { name: "Ketorolac Tromethamine (Toradol) Injection, 15 mg (HCPCS)", medicareRate: 4, fairRate: 18, category: "Medications" },
  "J2001": { name: "Lidocaine HCl Intravenous Injection, 10 mg (HCPCS)", medicareRate: 2, fairRate: 10, category: "Medications" },
  "J2270": { name: "Morphine Sulfate Injection, up to 10 mg (HCPCS)", medicareRate: 5, fairRate: 22, category: "Medications" },
  "J2405": { name: "Ondansetron HCl (Zofran) Injection, 1 mg (HCPCS)", medicareRate: 3, fairRate: 14, category: "Medications" },
  "J7030": { name: "Normal Saline IV Infusion Solution, 1000 mL (HCPCS)", medicareRate: 8, fairRate: 28, category: "Medications" },
  "J7050": { name: "Normal Saline IV Infusion Solution, 250 mL (HCPCS)", medicareRate: 5, fairRate: 18, category: "Medications" },
  "Q9967": { name: "Low-Osmolar Contrast Material, per mL (HCPCS)", medicareRate: 2, fairRate: 8, category: "Medications" },

  // Common Outpatient Procedures & Surgery (17)
  "10060": { name: "Incision & Drainage of Simple Skin Abscess", medicareRate: 165, fairRate: 295, category: "Procedures" },
  "11102": { name: "Tangential Skin Biopsy, Single Lesion", medicareRate: 118, fairRate: 215, category: "Procedures" },
  "12001": { name: "Simple Laceration Repair (2.5 cm or less)", medicareRate: 145, fairRate: 265, category: "Procedures" },
  "12002": { name: "Simple Laceration Repair (2.6 to 7.5 cm)", medicareRate: 178, fairRate: 325, category: "Procedures" },
  "17000": { name: "Destruction of Premalignant Skin Lesion, First", medicareRate: 78, fairRate: 145, category: "Procedures" },
  "20610": { name: "Major Joint Aspiration or Injection (Knee/Shoulder)", medicareRate: 105, fairRate: 195, category: "Procedures" },
  "29125": { name: "Application of Short Arm Splint", medicareRate: 72, fairRate: 140, category: "Procedures" },
  "29515": { name: "Application of Short Leg Splint", medicareRate: 84, fairRate: 160, category: "Procedures" },
  "43239": { name: "Upper GI Endoscopy (EGD) with Biopsy", medicareRate: 780, fairRate: 1350, category: "Procedures" },
  "45378": { name: "Diagnostic Colonoscopy, Flexible", medicareRate: 760, fairRate: 1290, category: "Procedures" },
  "45380": { name: "Colonoscopy with Biopsy", medicareRate: 920, fairRate: 1580, category: "Procedures" },
  "45385": { name: "Colonoscopy with Snare Polyp Removal", medicareRate: 985, fairRate: 1690, category: "Procedures" },
  "47562": { name: "Laparoscopic Gallbladder Removal (Cholecystectomy)", medicareRate: 2850, fairRate: 4850, category: "Procedures" },
  "49505": { name: "Initial Inguinal Hernia Repair, Adult", medicareRate: 2450, fairRate: 4150, category: "Procedures" },
  "59400": { name: "Routine Vaginal Delivery & Global Obstetric Care", medicareRate: 2480, fairRate: 4250, category: "Procedures" },
  "59510": { name: "Cesarean Delivery & Global Obstetric Care", medicareRate: 2790, fairRate: 4780, category: "Procedures" },
  "66984": { name: "Routine Cataract Extraction with Lens Implant", medicareRate: 1680, fairRate: 2850, category: "Procedures" },

  // Ambulance Transport, Rehab & Mental Health (10)
  "A0425": { name: "Ground Ambulance Mileage, per Statute Mile (HCPCS)", medicareRate: 9, fairRate: 18, category: "Transport" },
  "A0427": { name: "Emergency Ground Ambulance, Advanced Life Support (HCPCS)", medicareRate: 475, fairRate: 850, category: "Transport" },
  "A0429": { name: "Emergency Ground Ambulance, Basic Life Support (HCPCS)", medicareRate: 395, fairRate: 710, category: "Transport" },
  "97110": { name: "Physical Therapy Exercises (15 min unit)", medicareRate: 34, fairRate: 68, category: "Therapy" },
  "97112": { name: "Neuromuscular Re-education Therapy (15 min unit)", medicareRate: 38, fairRate: 75, category: "Therapy" },
  "97140": { name: "Manual Physical Therapy Techniques (15 min unit)", medicareRate: 32, fairRate: 64, category: "Therapy" },
  "97161": { name: "Physical Therapy Evaluation, Low Complexity", medicareRate: 108, fairRate: 190, category: "Therapy" },
  "90791": { name: "Psychiatric Diagnostic Evaluation (No Medical Services)", medicareRate: 188, fairRate: 310, category: "Mental Health" },
  "90834": { name: "Individual Psychotherapy, 45 Minutes", medicareRate: 106, fairRate: 175, category: "Mental Health" },
  "90837": { name: "Individual Psychotherapy, 60 Minutes", medicareRate: 156, fairRate: 255, category: "Mental Health" }
};

const NCCI_BUNDLING_RULES = [
  {
    primaryCodes: ["80048", "80050", "80053", "85025", "85027", "99283", "99284", "99285"],
    secondaryCode: "36415",
    ruleId: "NCCI-36415-BUNDLE",
    reason: "Routine venipuncture (36415) is routinely bundled into facility ED/lab panel rates and should not carry a separate unbundled fee."
  },
  {
    primaryCodes: ["99284", "99285"],
    secondaryCode: "96372",
    ruleId: "NCCI-96372-ED",
    reason: "Routine medication injection (96372) is often bundled into ED facility fees unless separately documented with modifier 25/59."
  },
  {
    primaryCodes: ["80053"],
    secondaryCode: "80048",
    ruleId: "NCCI-80048-IN-CMP",
    reason: "Basic Metabolic Panel (80048) is completely included inside Comprehensive Metabolic Panel (80053) and cannot be billed separately."
  },
  {
    primaryCodes: ["85025"],
    secondaryCode: "85027",
    ruleId: "NCCI-85027-IN-CBC",
    reason: "CBC without differential (85027) is a subset of CBC with differential (85025) and should not be billed on the same draw."
  },
  {
    primaryCodes: ["81001"],
    secondaryCode: "81002",
    ruleId: "NCCI-81002-IN-UA",
    reason: "Dipstick urinalysis (81002) is already included inside complete automated urinalysis with microscopy (81001)."
  },
  {
    primaryCodes: ["81001"],
    secondaryCode: "81003",
    ruleId: "NCCI-81003-IN-UA",
    reason: "Automated dipstick urinalysis (81003) is bundled into automated urinalysis with microscopy (81001)."
  },
  {
    primaryCodes: ["93000"],
    secondaryCode: "93005",
    ruleId: "NCCI-93005-IN-ECG",
    reason: "ECG tracing component (93005) is already billed inside the global Complete ECG code (93000)."
  },
  {
    primaryCodes: ["93000"],
    secondaryCode: "93010",
    ruleId: "NCCI-93010-IN-ECG",
    reason: "ECG interpretation component (93010) is already included in the global Complete ECG code (93000)."
  },
  {
    primaryCodes: ["71046"],
    secondaryCode: "71045",
    ruleId: "NCCI-71045-IN-CXR",
    reason: "Single-view Chest X-Ray (71045) is included when a 2-view Chest X-Ray (71046) is billed for the same exam."
  },
  {
    primaryCodes: ["99202", "99203", "99204", "99205", "99211", "99212", "99213", "99214", "99215", "99281", "99282", "99283", "99284", "99285"],
    secondaryCode: "94760",
    ruleId: "NCCI-94760-OXIMETRY",
    reason: "Routine pulse oximetry (94760) is bundled into E/M office and emergency visit fees under CMS NCCI rules."
  },
  {
    primaryCodes: ["45380", "45385"],
    secondaryCode: "45378",
    ruleId: "NCCI-45378-IN-COLO",
    reason: "Diagnostic colonoscopy (45378) is bundled when converted to biopsy (45380) or polypectomy (45385) in the same procedure."
  }
];

const PATIENT_PROTECTIONS = [
  {
    id: "NO_SURPRISES_ACT",
    title: "Federal No Surprises Act (45 CFR Part 149)",
    detail: "Prohibits balance billing for out-of-network emergency services and certain non-emergency services at in-network hospitals; uninsured/self-pay patients are entitled to a Good Faith Estimate."
  },
  {
    id: "IRS_501R",
    title: "Non-Profit Hospital Financial Assistance (IRS Section 501(r))",
    detail: "Tax-exempt hospitals must maintain a written Financial Assistance Policy (FAP), limit charges for eligible patients to Amounts Generally Billed (AGB), and pause extraordinary collection actions during review."
  },
  {
    id: "ITEMIZED_CPT_RIGHT",
    title: "Right to Itemized CPT/HCPCS Statement & Medical Records (HIPAA 45 CFR 164.524)",
    detail: "Patients have the right to request a full CPT/HCPCS-coded statement and clinical chart to verify every billed service actually occurred."
  },
  {
    id: "MEDICAL_DEBT_VALIDATION",
    title: "Debt Validation & Credit Reporting Protections (FDCPA 15 U.S.C. 1692g)",
    detail: "Patients may demand written verification of disputed medical debts within 30 days, and major US credit bureaus exclude paid medical debt and enforce a 1-year waiting period before reporting unpaid medical collections."
  }
];

function resolveRegion(rawRegion) {
  const key = String(rawRegion || "national").trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(REGION_FACTORS, key)) {
    return { key, ...REGION_FACTORS[key] };
  }
  return { key: "national", ...REGION_FACTORS.national };
}

const CATALOG_COUNT = Object.keys(CPT_RATES).length;

const MANIFEST = {
  spec_version: "0.3",
  brand: "FairCare Reference Peer",
  networks: [
    {
      name: "faircare_tariff",
      front_man: "faircare_coordinator",
      hocon: "./faircare_tariff.network.json",
      description: `Public read-only medical CPT & HCPCS benchmark (${CATALOG_COUNT} codes with regional pricing), NCCI bundling checker (${NCCI_BUNDLING_RULES.length} rules), and patient billing rights reference desk. Callable by any Open Agentic Web site via CORS and JSON-RPC 2.0 MCP.`,
      tags: ["agentified-website", "peer-registry", "public-mcp", "social-good"],
      sample_queries: [
        "Benchmark CPT and HCPCS codes 99284, 70450, 71046, 93000, 80053, 36415, A0427, J2405",
        "Check NCCI bundling rules for 80053, 80048, 85025, 36415, 94760",
        "What protections apply under the No Surprises Act and IRS 501(r)?"
      ]
    }
  ],
  llm_router: {
    base_url: "https://api.otari.ai/api/v1",
    mock: false,
    byok_router: "https://api.otari.ai/api/v1"
  },
  allowed_peers: [],
  peer_policy: {
    mode: "open",
    deny_origins: [],
    note: "Public read-only peer reference desk; accepts zero patient PHI and serves CORS-enabled artifacts and MCP tools."
  },
  agent_mcp: {
    protocol: "nsdeploy-agent-mcp/v1",
    network: "faircare_tariff",
    front_man: "faircare_coordinator",
    available: true,
    endpoint: `${PEER_ORIGIN}/mcp`,
    tools: ["lookup_cpt_rate", "check_bundling_rules", "get_patient_rights"]
  },
  theme: {
    primary: "#0369a1"
  },
  linking: {
    protocol: "nsdeploy-link/v1",
    exports: [
      {
        network: "faircare_tariff",
        front_man: "faircare_coordinator",
        aliases: ["faircare_tariff", "faircare_coordinator"],
        url: "faircare_tariff"
      }
    ],
    imports: [],
    link_updates: { mode: "browser-local" }
  },
  deployment: {
    mode: "edge-worker",
    self_contained_runtime: true,
    browser_mock: false,
    direct_byok: true,
    direct_mcp_requires_cors: true,
    public_mcp_facade: true
  },
  actions: {
    version: 1,
    bridge: "./bridge/action-bridge.html",
    agentTools: ["lookup_cpt_rate", "check_bundling_rules", "get_patient_rights"],
    effects: {
      read: ["lookup_cpt_rate", "check_bundling_rules", "get_patient_rights"]
    }
  }
};

const NETWORK = {
  metadata: {
    description: `FairCare Reference Peer: read-only multi-agent network providing public CMS-inspired CPT & HCPCS Level II benchmark ranges (${CATALOG_COUNT} codes across 5 US regions), ${NCCI_BUNDLING_RULES.length} NCCI unbundling checks, and US patient billing rights.`,
    sample_queries: MANIFEST.networks[0].sample_queries
  },
  llm_config: {
    model_name: "gpt-4o-mini",
    temperature: 0.1
  },
  max_steps: 8,
  sly_data_policy: {
    deny_by_default: true,
    accepts_phi: false,
    allow_inbound: ["locale", "currency", "region"]
  },
  tools: [
    {
      name: "faircare_coordinator",
      function: {
        description: "Front agent for FairCare Reference Peer. Routes CPT/HCPCS benchmark lookups to tariff_specialist and statutory billing rights inquiries to rights_specialist.",
        parameters: {
          type: "object",
          properties: {
            request: { type: "string", description: "Anonymous CPT/HCPCS codes, optional US region, or billing rights query (no patient PHI)." }
          },
          required: ["request"]
        }
      },
      instructions: "You are faircare_coordinator. Never request or store patient names, DOBs, or member IDs. Delegate CPT/HCPCS lookups and NCCI checks to tariff_specialist and statutory protections to rights_specialist.",
      tools: ["tariff_specialist", "rights_specialist"]
    },
    {
      name: "tariff_specialist",
      function: {
        description: "Looks up public reference rates for 5-digit CPT and HCPCS Level II codes (with optional regional adjustment) and flags NCCI bundling conflicts via the public read-only FairCare MCP service.",
        parameters: {
          type: "object",
          properties: {
            codes: { type: "array", items: { type: "string" } },
            region: { type: "string", enum: ["national", "northeast", "west", "midwest", "south"] }
          },
          required: ["codes"]
        }
      },
      instructions: "Use only grounded outputs from the FairCare MCP tools lookup_cpt_rate and check_bundling_rules.",
      tools: [
        {
          url: `${PEER_ORIGIN}/mcp`,
          tools: ["lookup_cpt_rate", "check_bundling_rules"]
        }
      ]
    },
    {
      name: "rights_specialist",
      function: {
        description: "Returns grounded statutory patient protections (No Surprises Act, IRS 501(r) charity care, HIPAA itemized bill rights, FDCPA debt validation).",
        parameters: {
          type: "object",
          properties: {
            scenario: { type: "string" }
          }
        }
      },
      instructions: "Return verified patient billing protections from get_patient_rights.",
      tools: [
        {
          url: `${PEER_ORIGIN}/mcp`,
          tools: ["get_patient_rights"]
        }
      ]
    }
  ]
};

const MCP_TOOL_SCHEMAS = [
  {
    name: "lookup_cpt_rate",
    description: `Look up public Medicare & FairCare reference benchmark rates (USD) for an array of 5-digit CPT or HCPCS Level II codes (${CATALOG_COUNT} codes), optionally adjusted by non-identifying US pricing region. Accepts zero PHI.`,
    inputSchema: {
      type: "object",
      required: ["codes"],
      properties: {
        codes: { type: "array", items: { type: "string" }, description: "Array of 5-digit CPT or HCPCS Level II codes (e.g. 99284, A0427, J2405)" },
        region: {
          type: "string",
          enum: ["national", "northeast", "west", "midwest", "south"],
          description: "Optional non-identifying US region for GPCI-style rate adjustment."
        },
        locale: { type: "string" }
      }
    }
  },
  {
    name: "check_bundling_rules",
    description: `Check a list of CPT/HCPCS codes on the same statement against ${NCCI_BUNDLING_RULES.length} CMS NCCI unbundling rules.`,
    inputSchema: {
      type: "object",
      required: ["codes"],
      properties: {
        codes: { type: "array", items: { type: "string" } }
      }
    }
  },
  {
    name: "get_patient_rights",
    description: "Return public US patient billing dispute protections (No Surprises Act, IRS 501(r), HIPAA itemized statement right, FDCPA debt validation).",
    inputSchema: {
      type: "object",
      properties: {
        scenario: { type: "string" }
      }
    }
  }
];

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" }
  });
}

function handleMcpRpc(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jsonResponse(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request object." } },
      400
    );
  }
  const id = body.id ?? null;
  const method = body.method;
  const params = body.params && typeof body.params === "object" && !Array.isArray(body.params) ? body.params : {};

  if (method === "initialize") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        serverInfo: { name: "faircare-reference-peer", version: "1.1.0" },
        capabilities: { tools: {} }
      }
    });
  }

  if (method === "tools/list") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOL_SCHEMAS }
    });
  }

  if (method === "tools/call") {
    const toolName = params.name;
    const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};

    if (toolName === "lookup_cpt_rate") {
      if (!Array.isArray(args.codes)) {
        return jsonResponse(
          { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: 'codes' must be an array of CPT/HCPCS strings." } },
          400
        );
      }
      if (args.codes.length > MAX_CODES_PER_REQUEST) {
        return jsonResponse(
          { jsonrpc: "2.0", id, error: { code: -32602, message: `Too many codes (max ${MAX_CODES_PER_REQUEST}).` } },
          400
        );
      }
      const regionInfo = resolveRegion(args.region);
      const codes = args.codes.map((c) => String(c).trim().slice(0, 32));
      const benchmarks = Object.create(null);
      const unknownSet = new Set();
      for (const rawCode of codes) {
        const normalized = rawCode.toUpperCase();
        if (BILLING_CODE_RE.test(normalized) && Object.prototype.hasOwnProperty.call(CPT_RATES, normalized)) {
          const base = CPT_RATES[normalized];
          benchmarks[normalized] = {
            name: base.name,
            category: base.category,
            medicareRate: Math.max(1, Math.round(base.medicareRate * regionInfo.factor)),
            fairRate: Math.max(1, Math.round(base.fairRate * regionInfo.factor))
          };
        } else {
          unknownSet.add(rawCode);
        }
      }
      const unknown = Array.from(unknownSet);
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: `Benchmarked ${Object.keys(benchmarks).length} CPT/HCPCS code(s) for ${regionInfo.label} (factor ${regionInfo.factor.toFixed(2)}x).`
            }
          ],
          structuredContent: {
            source: "FairCare Public Reference Dataset (CMS-inspired educational benchmarks, USD)",
            catalogSize: CATALOG_COUNT,
            region: regionInfo.key,
            regionLabel: regionInfo.label,
            regionFactor: regionInfo.factor,
            benchmarks,
            unknownCodes: unknown
          }
        }
      });
    }

    if (toolName === "check_bundling_rules") {
      if (!Array.isArray(args.codes)) {
        return jsonResponse(
          { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: 'codes' must be an array of CPT/HCPCS strings." } },
          400
        );
      }
      if (args.codes.length > MAX_CODES_PER_REQUEST) {
        return jsonResponse(
          { jsonrpc: "2.0", id, error: { code: -32602, message: `Too many codes (max ${MAX_CODES_PER_REQUEST}).` } },
          400
        );
      }
      const codes = new Set(
        args.codes.map((c) => String(c).trim().toUpperCase()).filter((c) => BILLING_CODE_RE.test(c))
      );
      const conflicts = [];
      for (const rule of NCCI_BUNDLING_RULES) {
        if (codes.has(rule.secondaryCode)) {
          const hitPrimary = rule.primaryCodes.find((p) => codes.has(p));
          if (hitPrimary) {
            conflicts.push({
              ruleId: rule.ruleId,
              primaryCode: hitPrimary,
              secondaryCode: rule.secondaryCode,
              reason: rule.reason
            });
          }
        }
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Found ${conflicts.length} NCCI bundling alert(s).` }],
          structuredContent: { conflicts, rulesChecked: NCCI_BUNDLING_RULES.length }
        }
      });
    }

    if (toolName === "get_patient_rights") {
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Returned ${PATIENT_PROTECTIONS.length} patient protections.` }],
          structuredContent: {
            protections: PATIENT_PROTECTIONS,
            disclaimer: "Educational reference information only; not legal or medical advice."
          }
        }
      });
    }

    return jsonResponse({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unknown MCP tool '${toolName}'.` }
    });
  }

  return jsonResponse({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Unsupported MCP method '${method}'.` }
  });
}

function renderHomePage() {
  const categories = Array.from(new Set(Object.values(CPT_RATES).map((v) => v.category)));
  const categoryOptions = categories.map((c) => `<option value="${c}">${c}</option>`).join("");
  const regionOptions = Object.entries(REGION_FACTORS)
    .map(([k, v]) => `<option value="${k}">${v.label} (${v.factor.toFixed(2)}x)</option>`)
    .join("");
  const rows = Object.entries(CPT_RATES)
    .map(
      ([code, info]) =>
        `<tr data-code="${code}" data-cat="${info.category}" data-med="${info.medicareRate}" data-fair="${info.fairRate}" data-name="${info.name.toLowerCase()}"><td class="mono">${code}</td><td>${info.name}</td><td class="cat-text">${info.category}</td><td class="num med-cell">$${info.medicareRate}</td><td class="num fair-cell">$${info.fairRate}</td></tr>`
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>FairCare Reference Peer | Public CPT/HCPCS rates and patient rights</title>
  <style>
    @import url("https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap");
    * { box-sizing: border-box; }
    body { font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; background: #ffffff; color: #09090b; line-height: 1.45; font-size: 13.5px; -webkit-font-smoothing: antialiased; }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 24px 20px 48px; }
    h1 { margin: 0 0 4px; font-size: 18px; font-weight: 600; letter-spacing: -0.02em; }
    .muted { color: #71717a; margin: 0 0 16px; }
    .muted a { color: #1d4ed8; text-decoration: none; }
    .muted a:hover { text-decoration: underline; }
    .stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); background: #fafafa; border: 1px solid #e4e4e7; border-radius: 4px; margin-bottom: 14px; overflow: hidden; }
    .stat { padding: 10px 14px; border-right: 1px solid #e4e4e7; display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
    .stat:last-child { border-right: none; }
    @media (max-width: 720px) { .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } .stat { border-bottom: 1px solid #e4e4e7; } }
    .stat-k { font-size: 12px; color: #71717a; font-weight: 500; }
    .stat-v { font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 16px; font-weight: 600; color: #09090b; }
    .links { display: flex; gap: 14px; flex-wrap: wrap; margin-bottom: 18px; font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 12px; }
    .links a { color: #52525b; text-decoration: none; }
    .links a:hover { color: #09090b; text-decoration: underline; }
    .card { border-top: 1px solid #e4e4e7; padding: 16px 0 20px; }
    h2 { margin: 0 0 6px; font-size: 13.5px; font-weight: 600; }
    .toolbar { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0 12px; }
    input, select { font-family: inherit; font-size: 12.5px; padding: 6px 9px; border: 1px solid #d4d4d8; border-radius: 4px; background: #ffffff; color: #09090b; outline: none; }
    input:focus, select:focus { border-color: #09090b; }
    input { flex: 1 1 220px; }
    .table-scroll { max-height: 480px; overflow-y: auto; border: 1px solid #e4e4e7; border-radius: 4px; padding: 6px; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    th, td { padding: 8px 10px; border-bottom: 1px solid #e4e4e7; text-align: left; }
    th { position: sticky; top: 0; background: #fafafa; font-size: 11px; font-weight: 600; color: #71717a; z-index: 1; }
    tbody tr:hover { background: #fafafa; }
    .cat-text { font-size: 12px; color: #71717a; }
    .mono { font-family: "JetBrains Mono", ui-monospace, monospace; font-weight: 600; }
    .num { text-align: right; font-family: "JetBrains Mono", ui-monospace, monospace; font-variant-numeric: tabular-nums; }
    button { background: #111827; color: #ffffff; border: 1px solid #111827; padding: 6px 12px; border-radius: 4px; font-family: inherit; font-size: 12.5px; font-weight: 500; cursor: pointer; }
    button:hover:not(:disabled) { background: #27272a; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-secondary { background: #ffffff; color: #09090b; border: 1px solid #d4d4d8; }
    .btn-secondary:hover:not(:disabled) { background: #f4f4f5; }
    button:focus-visible, a:focus-visible, summary:focus-visible { outline: 2px solid #09090b; outline-offset: 2px; }
    pre { background: #fafafa; color: #09090b; border: 1px solid #e4e4e7; padding: 12px; border-radius: 4px; overflow-x: auto; font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 11.5px; margin-bottom: 0; max-height: 280px; }
    .agent-settings { margin: 8px 0 12px; border: 1px solid #e4e4e7; border-radius: 4px; background: #fafafa; }
    .agent-settings summary { padding: 8px 12px; cursor: pointer; font-size: 12.5px; font-weight: 500; color: #09090b; display: flex; justify-content: space-between; align-items: center; }
    .agent-settings-body { padding: 10px 12px 12px; border-top: 1px solid #e4e4e7; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 12px; }
    @media (max-width: 720px) { .agent-settings-body { grid-template-columns: 1fr; } }
    .field { display: flex; flex-direction: column; gap: 3px; }
    .field label { font-size: 11px; font-weight: 500; color: #52525b; }
    .field input, .field select { flex: none; width: 100%; }
    .settings-actions { grid-column: 1 / -1; display: flex; gap: 8px; align-items: center; justify-content: flex-end; margin-top: 4px; }
    .agent-thread { border: 1px solid #e4e4e7; border-radius: 4px; background: #fafafa; padding: 10px 12px; min-height: 54px; max-height: 260px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; font-size: 12.5px; }
    .turn-q { font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 11px; color: #52525b; }
    .turn-a { color: #09090b; white-space: pre-wrap; }
    .status-tag { font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 11px; color: #52525b; }
  </style>
</head>
<body>
  <main class="wrap">
    <h1>FairCare Reference Peer</h1>
    <p class="muted">Public CPT and HCPCS reference rates, NCCI bundling rules, and patient billing rights. Used by <a href="https://clearbill-desk.ricardoramos3110.workers.dev/">ClearBill Desk</a> without receiving personal data.</p>

    <div class="stats">
      <div class="stat"><div class="stat-k">Billing codes</div><div class="stat-v">${CATALOG_COUNT}</div></div>
      <div class="stat"><div class="stat-k">NCCI rules</div><div class="stat-v">${NCCI_BUNDLING_RULES.length}</div></div>
      <div class="stat"><div class="stat-k">US regions</div><div class="stat-v">${Object.keys(REGION_FACTORS).length}</div></div>
      <div class="stat"><div class="stat-k">Patient data accepted</div><div class="stat-v">0 bytes</div></div>
    </div>

    <div class="links">
      <a href="/agent-manifest.json">agent-manifest.json</a>
      <a href="/faircare_tariff.network.json">network.json</a>
      <a href="/links.json">links.json</a>
      <a href="/.well-known/agent-card.json">agent-card.json</a>
      <a href="/tariff-data.json">tariff-data.json</a>
    </div>

    <section class="card" aria-label="FairCare agent assistant">
      <h2>Ask FairCare Agent</h2>
      <p class="muted" style="margin-bottom: 10px;">Runs the published <code>faircare_tariff</code> multi-agent network in your browser against this site's read-only MCP endpoint.</p>
      <details id="fcSettings" class="agent-settings">
        <summary>
          <span>AI model settings</span>
          <span id="fcModeStatus" class="status-tag">Local MCP (no key)</span>
        </summary>
        <div class="agent-settings-body">
          <div class="field">
            <label for="fcPreset">Provider preset</label>
            <select id="fcPreset">
              <option value="https://api.otari.ai/api/v1|alibaba/qwen3.8-flash">Mozilla Otari (api.otari.ai)</option>
              <option value="https://eu.api.otari.ai/api/v1|alibaba/qwen3.8-flash">Mozilla Otari EU (eu.api.otari.ai)</option>
              <option value="https://api.openai.com/v1|gpt-4o-mini">OpenAI (api.openai.com)</option>
              <option value="https://openrouter.ai/api/v1|openai/gpt-4o-mini">OpenRouter (openrouter.ai)</option>
              <option value="https://generativelanguage.googleapis.com/v1beta/openai|gemini-2.5-flash">Google Gemini (generativelanguage.googleapis.com)</option>
              <option value="https://api.groq.com/openai/v1|openai/gpt-oss-120b">Groq (api.groq.com)</option>
              <option value="https://router.huggingface.co/v1|Qwen/Qwen2.5-72B-Instruct">Hugging Face (router.huggingface.co)</option>
              <option value="http://localhost:11434/v1|llama3.2">Ollama local (localhost:11434)</option>
            </select>
          </div>
          <div class="field">
            <label for="fcApiKey">API key (browser only)</label>
            <input id="fcApiKey" data-agent-check="key" type="password" placeholder="otk_... or sk-..." autocomplete="off" />
          </div>
          <div class="field">
            <label for="fcBaseUrl">Provider URL</label>
            <input id="fcBaseUrl" type="url" value="https://api.otari.ai/api/v1" />
          </div>
          <div class="field">
            <label for="fcModel">Model</label>
            <input id="fcModel" type="text" value="alibaba/qwen3.8-flash" />
          </div>
          <div class="settings-actions">
            <button id="fcClearKey" type="button" class="btn-secondary">Clear key</button>
            <button id="fcSaveKey" data-agent-check="key-save" type="button">Save settings</button>
          </div>
        </div>
      </details>
      <div class="toolbar">
        <input id="fcQuery" data-agent-check="input" type="text" placeholder="Ask about a CPT/HCPCS code (e.g. 99284, 36415), NCCI bundling, or patient rights..." aria-label="Ask FairCare agent" />
        <button id="fcSend" data-agent-check="send" type="button">Ask</button>
      </div>
      <div id="fcThread" class="agent-thread" aria-live="polite">
        <span class="muted" style="margin:0;">Enter a question to query the FairCare agent network locally or with your own model key.</span>
      </div>
    </section>

    <div class="card">
      <h2>Live MCP test (POST /mcp)</h2>
      <div class="toolbar">
        <select id="mcpRegion">${regionOptions}</select>
        <button id="testBtn" type="button">Test lookup (5 sample codes)</button>
      </div>
      <pre id="out">Select Test lookup to call POST /mcp.</pre>
    </div>

    <div class="card">
      <h2>Reference catalog (USD)</h2>
      <div class="toolbar">
        <input id="searchInput" type="search" placeholder="Search code or service (e.g. MRI, A0427, 80053)..." />
        <select id="catFilter"><option value="">All categories (${categories.length})</option>${categoryOptions}</select>
        <select id="tableRegion">${regionOptions}</select>
      </div>
      <div class="muted" id="rowCount" style="margin-bottom: 10px; font-size: 12px;">${CATALOG_COUNT} of ${CATALOG_COUNT} codes</div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Code</th><th>Service</th><th>Category</th><th class="num">Medicare</th><th class="num">FairCare</th></tr></thead>
          <tbody id="tariffBody">${rows}</tbody>
        </table>
      </div>
    </div>
  </main>
  <script>
    const REGION_MAP = ${JSON.stringify(REGION_FACTORS)};
    const PROVIDERS = [
      { prefix: "otk_v1_eu_", url: "https://eu.api.otari.ai/api/v1", model: "alibaba/qwen3.8-flash" },
      { prefix: "otk_", url: "https://api.otari.ai/api/v1", model: "alibaba/qwen3.8-flash" },
      { prefix: "sk-or-", url: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini" },
      { prefix: "AIza", url: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-flash" },
      { prefix: "AQ.", url: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-flash" },
      { prefix: "gsk_", url: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b" },
      { prefix: "hf_", url: "https://router.huggingface.co/v1", model: "Qwen/Qwen2.5-72B-Instruct" },
      { prefix: "sk-proj-", url: "https://api.openai.com/v1", model: "gpt-4o-mini" },
      { prefix: "sk-svcacct-", url: "https://api.openai.com/v1", model: "gpt-4o-mini" },
      { prefix: "sk-", url: "https://api.openai.com/v1", model: "gpt-4o-mini" }
    ];

    const fcState = {
      baseUrl: "https://api.otari.ai/api/v1",
      model: "alibaba/qwen3.8-flash",
      apiKey: "",
      network: null,
      mcpTools: null
    };

    function detectProvider(key) {
      const k = String(key || "").trim();
      if (!k || k.startsWith("sk-ant-")) return null;
      let hit = null;
      for (const p of PROVIDERS) {
        if (k.startsWith(p.prefix) && (!hit || p.prefix.length > hit.prefix.length)) hit = p;
      }
      return hit;
    }

    const fcSettings = document.getElementById("fcSettings");
    const fcPreset = document.getElementById("fcPreset");
    const fcBaseUrl = document.getElementById("fcBaseUrl");
    const fcModel = document.getElementById("fcModel");
    const fcApiKey = document.getElementById("fcApiKey");
    const fcModeStatus = document.getElementById("fcModeStatus");
    const fcQuery = document.getElementById("fcQuery");
    const fcSend = document.getElementById("fcSend");
    const fcThread = document.getElementById("fcThread");
    let fcManualRouter = false;

    function syncFcStatus() {
      const hasKey = Boolean(fcState.apiKey) || /^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?/i.test(fcState.baseUrl);
      fcModeStatus.textContent = hasKey ? "BYOK: " + fcState.model.split("/").pop() : "Local MCP (no key)";
    }

    function applyFcDetected(rawKey) {
      const hit = detectProvider(rawKey);
      if (!hit) return;
      const curBase = fcBaseUrl.value.trim().replace(/\\/+$/, "");
      if (!fcManualRouter || curBase !== hit.url) {
        fcBaseUrl.value = hit.url;
        fcModel.value = hit.model;
        for (const opt of fcPreset.options) {
          if (opt.value.startsWith(hit.url + "|")) { fcPreset.value = opt.value; break; }
        }
        fcManualRouter = false;
      }
    }

    fcPreset.addEventListener("change", () => {
      const [u, m] = fcPreset.value.split("|");
      fcBaseUrl.value = u;
      fcModel.value = m;
      fcManualRouter = true;
    });
    fcBaseUrl.addEventListener("input", () => { fcManualRouter = true; });
    fcModel.addEventListener("input", () => { fcManualRouter = true; });
    fcApiKey.addEventListener("input", (e) => applyFcDetected(e.target.value));

    function saveFcSettings() {
      const key = fcApiKey.value.trim();
      if (key) applyFcDetected(key);
      fcState.baseUrl = fcBaseUrl.value.trim().replace(/\\/+$/, "") || "https://api.otari.ai/api/v1";
      fcState.model = fcModel.value.trim() || "alibaba/qwen3.8-flash";
      fcState.apiKey = key;
      syncFcStatus();
      fcSettings.open = false;
    }

    document.getElementById("fcSaveKey").addEventListener("click", saveFcSettings);
    fcApiKey.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); saveFcSettings(); }
    });
    document.getElementById("fcClearKey").addEventListener("click", () => {
      fcApiKey.value = "";
      fcState.apiKey = "";
      fcManualRouter = false;
      syncFcStatus();
    });

    function appendTurn(question, answer) {
      if (fcThread.querySelector("span.muted")) fcThread.innerHTML = "";
      const wrap = document.createElement("div");
      const q = document.createElement("div");
      q.className = "turn-q";
      q.textContent = "> " + question;
      const a = document.createElement("div");
      a.className = "turn-a";
      a.textContent = answer;
      wrap.append(q, a);
      fcThread.appendChild(wrap);
      fcThread.scrollTop = fcThread.scrollHeight;
    }

    async function loadNetwork() {
      if (fcState.network) return fcState.network;
      const res = await fetch("/faircare_tariff.network.json");
      fcState.network = await res.json();
      return fcState.network;
    }

    async function mcpRpc(method, params) {
      const res = await fetch("/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "fc-" + Date.now(), method, params: params || {} })
      });
      return res.json();
    }

    async function discoverMcp() {
      if (fcState.mcpTools) return fcState.mcpTools;
      const rpc = await mcpRpc("tools/list", {});
      fcState.mcpTools = (rpc && rpc.result && Array.isArray(rpc.result.tools)) ? rpc.result.tools : [];
      return fcState.mcpTools;
    }

    async function runByokAgent(network, agentName, userText, depth) {
      if (depth > 3) return "Max agent depth reached.";
      const byName = new Map(network.tools.map((t) => [t.name, t]));
      const def = byName.get(agentName);
      if (!def) return "Unknown agent " + agentName;

      const compiled = [];
      const dispatch = new Map();
      for (const ref of def.tools || []) {
        if (typeof ref === "string") {
          const sub = byName.get(ref);
          if (sub && sub.instructions) {
            compiled.push({
              type: "function",
              function: {
                name: sub.name,
                description: (sub.function && sub.function.description) || sub.instructions,
                parameters: (sub.function && sub.function.parameters) || { type: "object", properties: { request: { type: "string" } } }
              }
            });
            dispatch.set(sub.name, async (args) => runByokAgent(network, sub.name, typeof args === "string" ? args : JSON.stringify(args), depth + 1));
          }
        } else if (ref && typeof ref === "object" && ref.url) {
          const discovered = await discoverMcp();
          const allow = Array.isArray(ref.tools) && ref.tools.length ? new Set(ref.tools) : null;
          for (const tool of discovered) {
            if (allow && !allow.has(tool.name)) continue;
            compiled.push({
              type: "function",
              function: {
                name: tool.name,
                description: tool.description || ("MCP tool " + tool.name),
                parameters: tool.inputSchema || { type: "object", properties: {} }
              }
            });
            dispatch.set(tool.name, async (args) => {
              const rpc = await mcpRpc("tools/call", { name: tool.name, arguments: args || {} });
              return rpc.result || rpc.error || rpc;
            });
          }
        }
      }

      const messages = [
        { role: "system", content: def.instructions || ("You are " + def.name + ".") },
        { role: "user", content: userText }
      ];

      for (let step = 0; step < 6; step++) {
        const body = { model: fcState.model, temperature: 0.1, messages };
        if (compiled.length) { body.tools = compiled; body.tool_choice = "auto"; }
        const headers = { "Content-Type": "application/json" };
        if (fcState.apiKey) headers.Authorization = "Bearer " + fcState.apiKey;
        const res = await fetch(fcState.baseUrl + "/chat/completions", {
          method: "POST",
          headers,
          body: JSON.stringify(body)
        });
        if (!res.ok) {
          const errTxt = await res.text();
          throw new Error("Router error (" + res.status + "): " + errTxt.slice(0, 180));
        }
        const data = await res.json();
        const msg = data && data.choices && data.choices[0] && data.choices[0].message;
        if (!msg) return "No reply from model.";
        const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
        messages.push({ role: "assistant", content: typeof msg.content === "string" ? msg.content : "", ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
        if (!toolCalls.length) return (msg.content || "").trim() || "Completed.";

        for (const tc of toolCalls) {
          const fn = tc.function && tc.function.name;
          let parsedArgs = {};
          try { parsedArgs = JSON.parse((tc.function && tc.function.arguments) || "{}"); } catch {}
          const handler = dispatch.get(fn);
          let out;
          try {
            out = handler ? await handler(parsedArgs) : { error: "Unknown tool " + fn };
          } catch (err) {
            out = { error: err.message };
          }
          messages.push({ role: "tool", tool_call_id: tc.id, name: fn, content: typeof out === "string" ? out : JSON.stringify(out) });
        }
      }
      return "Finished tool turns.";
    }

    async function runLocalMcp(question) {
      const codes = Array.from(new Set((question.match(/\\b(?:\\d{5}|[A-V]\\d{4})\\b/gi) || []).map((c) => c.toUpperCase())));
      if (/right|surprises|501\\(r\\)|charity|hipaa|fdcpa|debt/i.test(question)) {
        const rpc = await mcpRpc("tools/call", { name: "get_patient_rights", arguments: { scenario: question } });
        const list = (rpc.result && rpc.result.structuredContent && rpc.result.structuredContent.protections) || [];
        return list.map((p) => p.title + ": " + p.detail).join("\\n");
      }
      const targetCodes = codes.length ? codes : ["99284", "93000", "80053", "36415"];
      const rateRpc = await mcpRpc("tools/call", { name: "lookup_cpt_rate", arguments: { codes: targetCodes, region: document.getElementById("mcpRegion").value } });
      const ncciRpc = await mcpRpc("tools/call", { name: "check_bundling_rules", arguments: { codes: targetCodes } });
      const lines = [];
      const bm = (rateRpc.result && rateRpc.result.structuredContent && rateRpc.result.structuredContent.benchmarks) || {};
      for (const [c, v] of Object.entries(bm)) {
        lines.push(c + " (" + v.name + "): Medicare $" + v.medicareRate + ", FairCare $" + v.fairRate);
      }
      const conflicts = (ncciRpc.result && ncciRpc.result.structuredContent && ncciRpc.result.structuredContent.conflicts) || [];
      if (conflicts.length) {
        lines.push("NCCI bundling alerts: " + conflicts.map((c) => c.secondaryCode + " in " + c.primaryCode).join(", "));
      }
      return lines.join("\\n") || "No matching codes found in catalog.";
    }

    async function handleAsk() {
      const q = fcQuery.value.trim();
      if (!q) return;
      fcQuery.value = "";
      fcSend.disabled = true;
      fcSend.textContent = "Running...";
      try {
        const useByok = Boolean(fcState.apiKey) || /^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?/i.test(fcState.baseUrl);
        let answer;
        if (useByok) {
          const net = await loadNetwork();
          answer = await runByokAgent(net, "faircare_coordinator", q, 0);
        } else {
          answer = await runLocalMcp(q);
        }
        appendTurn(q, answer);
      } catch (err) {
        appendTurn(q, "Error: " + err.message);
      } finally {
        fcSend.disabled = false;
        fcSend.textContent = "Ask";
      }
    }

    fcSend.addEventListener("click", handleAsk);
    fcQuery.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); handleAsk(); }
    });

    document.getElementById("testBtn").addEventListener("click", async () => {
      const out = document.getElementById("out");
      const region = document.getElementById("mcpRegion").value;
      out.textContent = "Calling POST /mcp...";
      const res = await fetch("/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "demo-1",
          method: "tools/call",
          params: { name: "lookup_cpt_rate", arguments: { codes: ["99284", "70450", "A0427", "J2405", "36415"], region } }
        })
      });
      out.textContent = JSON.stringify(await res.json(), null, 2);
    });

    const searchInput = document.getElementById("searchInput");
    const catFilter = document.getElementById("catFilter");
    const tableRegion = document.getElementById("tableRegion");
    const rowCount = document.getElementById("rowCount");
    const tableRows = Array.from(document.querySelectorAll("#tariffBody tr"));

    function updateTable() {
      const q = searchInput.value.trim().toLowerCase();
      const cat = catFilter.value;
      const factor = (REGION_MAP[tableRegion.value] || REGION_MAP.national).factor;
      let shown = 0;
      for (const tr of tableRows) {
        const matchQ = !q || tr.dataset.code.toLowerCase().includes(q) || tr.dataset.name.includes(q) || tr.dataset.cat.toLowerCase().includes(q);
        const matchCat = !cat || tr.dataset.cat === cat;
        const visible = matchQ && matchCat;
        tr.style.display = visible ? "" : "none";
        if (visible) shown++;
        tr.querySelector(".med-cell").textContent = "$" + Math.max(1, Math.round(Number(tr.dataset.med) * factor));
        tr.querySelector(".fair-cell").textContent = "$" + Math.max(1, Math.round(Number(tr.dataset.fair) * factor));
      }
      rowCount.textContent = "Showing " + shown + " of " + tableRows.length + " codes (" + (REGION_MAP[tableRegion.value] || REGION_MAP.national).label + ")";
    }
    searchInput.addEventListener("input", updateTable);
    catFilter.addEventListener("change", updateTable);
    tableRegion.addEventListener("change", updateTable);
  </script>
</body>
</html>`;
}

function renderBridgeHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="robots" content="noindex" />
  <title>FairCare Peer Action Bridge</title>
  <script type="module" src="/bridge/action-bridge.js"></script>
</head>
<body></body>
</html>`;
}

const BRIDGE_JS = `window.addEventListener("message", async (event) => {
  const msg = event.data;
  if (!msg || msg.protocol !== "oaw-action-bridge/v1") return;
  const validOrigin = typeof event.origin === "string" && (/^https:\\/\\//i.test(event.origin) || /^http:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?$/i.test(event.origin));
  if (!event.ports?.[0] && !validOrigin) return;
  const reply = (p) => event.ports?.[0] ? event.ports[0].postMessage(p) : event.source?.postMessage(p, event.origin);
  if (msg.type === "list_actions") {
    reply({ ok: true, network: "faircare_tariff", actions: ["lookup_cpt_rate", "check_bundling_rules", "get_patient_rights"] });
  } else if (msg.type === "invoke") {
    const res = await fetch("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "bridge", method: "tools/call", params: { name: msg.action, arguments: msg.args || {} } })
    });
    reply({ ok: true, result: await res.json() });
  }
});
`;

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (path === "/mcp") {
      if (request.method !== "POST") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Use POST for JSON-RPC 2.0 MCP calls." } }),
          {
            status: 405,
            headers: { ...CORS_HEADERS, Allow: "POST, OPTIONS", "Content-Type": "application/json; charset=utf-8" }
          }
        );
      }
      try {
        const rawText = await request.text();
        if (new TextEncoder().encode(rawText).byteLength > MAX_MCP_BODY_BYTES) {
          return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large." } }, 413);
        }
        const body = JSON.parse(rawText);
        return handleMcpRpc(body);
      } catch {
        return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, 400);
      }
    }

    if (path === "/agent-manifest.json") return jsonResponse(MANIFEST);
    if (path === "/faircare_tariff.network.json") return jsonResponse(NETWORK);
    if (path === "/links.json") return jsonResponse({ version: 1, networks: { faircare_tariff: {} } });
    if (path === "/tariff-data.json") {
      return jsonResponse({
        catalogSize: CATALOG_COUNT,
        regions: REGION_FACTORS,
        rates: CPT_RATES,
        bundlingRules: NCCI_BUNDLING_RULES,
        protections: PATIENT_PROTECTIONS
      });
    }
    if (path === "/.well-known/nsdeploy.json") return jsonResponse(MANIFEST.linking);
    if (path === "/.well-known/nsdeploy-agent.json") return jsonResponse(MANIFEST.agent_mcp);
    if (path === "/.well-known/agent-card.json") {
      return jsonResponse({
        name: "FairCare Reference Peer",
        description: MANIFEST.networks[0].description,
        url: PEER_ORIGIN,
        version: "1.1.0",
        protocolVersion: "0.3.0",
        skills: MCP_TOOL_SCHEMAS.map((t) => ({ id: t.name, name: t.name, description: t.description }))
      });
    }
    if (path === "/bridge/action-bridge.html") {
      return new Response(renderBridgeHtml(), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors *;"
        }
      });
    }
    if (path === "/bridge/action-bridge.js") {
      return new Response(BRIDGE_JS, {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "text/javascript; charset=utf-8"
        }
      });
    }
    if (path === "/bridge/agent-manifest.json") {
      return jsonResponse({
        networks: [{ name: "faircare_tariff" }],
        actions: { version: 1 }
      });
    }
    if (path === "/" || path === "/index.html") {
      return new Response(renderHomePage(), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "text/html; charset=utf-8",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; object-src 'none'; base-uri 'self'; frame-ancestors 'none';"
        }
      });
    }

    return jsonResponse({ error: "Not found", available: ["/agent-manifest.json", "/faircare_tariff.network.json", "/mcp", "/tariff-data.json"] }, 404);
  }
};
