/**
 * Fetches the payloads the risk model needs, from cBioPortal's own REST API.
 *
 * These requests go to the portal, same origin, with no Authorization header
 * and no credentials option: the browser attaches the session cookie by
 * itself. That is deliberate and is the reason the risk service never talks to
 * cBioPortal. The data is retrieved under the signed-in user's own rights and
 * then handed on, so the service holds no portal credentials and cannot be
 * used to read a patient the user is not entitled to see.
 *
 * Unlike `portal.ts`, nothing here touches cBioPortal internals. This is the
 * public REST API, so it is not part of the per-upgrade check surface.
 */

export interface ClinicalDatum {
    clinicalAttributeId: string;
    value: string;
    patientId?: string;
    sampleId?: string;
}

export interface MolecularProfile {
    molecularProfileId: string;
    molecularAlterationType: string;
    datatype?: string;
}

/** As cBioPortal returns them: identifiers, profile ids, genomic coordinates. */
interface RawAlteration {
    hugoGeneSymbol?: string;
    gene?: { hugoGeneSymbol?: string };
    mutationType?: string;
    variantClassification?: string;
    alteration?: number;
}

/**
 * The fields the model reads, and nothing else.
 *
 * cBioPortal's responses carry studyId, patientId, sampleId, molecularProfileId
 * and the full genomic coordinates of every variant. Forwarding them verbatim
 * would hand the risk service an identified record, which contradicts the whole
 * reason the service is stateless and has no route back to the portal. So the
 * payload is reduced here, in the browser, before it leaves the page.
 *
 * risk/verify-risk.mjs asserts that no identifier reaches the service, so this
 * cannot quietly regress.
 */
export interface MinimalAlteration {
    hugoGeneSymbol?: string;
    mutationType?: string;
    variantClassification?: string;
    alteration?: number;
}

export interface MinimalClinicalDatum {
    clinicalAttributeId: string;
    value: string;
}

/**
 * What one molecular profile covers for this sample, from the portal's
 * gene-panel data. `profiled: false` means there is no data for the sample in
 * this profile, or the study has no such profile, or it could not be read.
 * `genes` are the genes the sample's panel tested. Profiled with no panel id:
 * whole exome or genome, so every gene was tested.
 *
 * Without this the service cannot tell "no alteration found" from "never
 * looked": an absent copy-number profile would read as a tumour with no copy-
 * number changes, and a panel it does not store would read as testing every
 * gene.
 */
export interface ProfileCoverage {
    profiled: boolean;
    genePanelId?: string;
    genes?: string[];
}

/** A profile left out means it could not be determined; the service then
 *  falls back to the GENE_PANEL attribute, as before coverage existed. */
export interface Coverage {
    mutations?: ProfileCoverage;
    discrete_cna?: ProfileCoverage;
}

export interface PatientPayloads {
    clinical_data: MinimalClinicalDatum[];
    mutations: MinimalAlteration[];
    discrete_cna: MinimalAlteration[];
    coverage: Coverage;
}

/** As cBioPortal returns it; only genePanelId and profiled are kept. */
interface GenePanelData {
    genePanelId?: string;
    profiled: boolean;
}

interface GenePanel {
    genePanelId: string;
    genes: { hugoGeneSymbol: string }[];
}

function minimalClinical(items: ClinicalDatum[]): MinimalClinicalDatum[] {
    return items.map(item => ({
        clinicalAttributeId: item.clinicalAttributeId,
        value: item.value,
    }));
}

/** Mutations and discrete CNA reduce to the same three fields the model uses. */
function minimalAlterations(items: RawAlteration[]): MinimalAlteration[] {
    return items.map(item => ({
        hugoGeneSymbol: item.hugoGeneSymbol ?? item.gene?.hugoGeneSymbol,
        mutationType: item.mutationType,
        variantClassification: item.variantClassification,
        alteration: item.alteration,
    }));
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    if (!response.ok) {
        throw new Error(`${init?.method ?? 'GET'} ${url} returned ${response.status}`);
    }
    return (await response.json()) as T;
}

function postBody(sampleId: string): RequestInit {
    return {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sampleIds: [sampleId] }),
    };
}

/**
 * Profile ids follow a convention (`<studyId>_mutations`) but are not
 * guaranteed to, so they are looked up rather than constructed.
 */
async function profiles(api: string, studyId: string) {
    const all = await json<MolecularProfile[]>(
        `${api}/studies/${encodeURIComponent(studyId)}/molecular-profiles`
    );
    return {
        mutation: all.find(p => p.molecularAlterationType === 'MUTATION_EXTENDED'),
        cna: all.find(
            p =>
                p.molecularAlterationType === 'COPY_NUMBER_ALTERATION' &&
                p.datatype === 'DISCRETE'
        ),
    };
}

/**
 * A panel's gene list is the same for every patient, so it is fetched once per
 * page. A failed fetch is not cached, so a later patient can retry it.
 */
const panelGenes = new Map<string, Promise<string[]>>();

function genesOfPanel(api: string, genePanelId: string): Promise<string[]> {
    const key = `${api}|${genePanelId}`;
    let cached = panelGenes.get(key);
    if (!cached) {
        cached = json<GenePanel>(
            `${api}/gene-panels/${encodeURIComponent(genePanelId)}`
        ).then(panel => panel.genes.map(gene => gene.hugoGeneSymbol));
        cached.catch(() => panelGenes.delete(key));
        panelGenes.set(key, cached);
    }
    return cached;
}

/**
 * Coverage of one profile for one sample. Undefined when the portal could not
 * say, which the service treats as "not stated" rather than as either answer.
 */
async function coverageOf(
    api: string,
    profile: MolecularProfile | undefined,
    sampleId: string
): Promise<ProfileCoverage | undefined> {
    if (!profile) {
        return { profiled: false };
    }
    let rows: GenePanelData[];
    try {
        rows = await json<GenePanelData[]>(
            `${api}/molecular-profiles/${encodeURIComponent(
                profile.molecularProfileId
            )}/gene-panel-data/fetch`,
            postBody(sampleId)
        );
    } catch {
        return undefined;
    }
    const row = rows[0];
    if (!row) {
        return undefined;
    }
    if (!row.profiled) {
        return { profiled: false };
    }
    if (!row.genePanelId) {
        return { profiled: true };
    }
    try {
        return {
            profiled: true,
            genePanelId: row.genePanelId,
            genes: await genesOfPanel(api, row.genePanelId),
        };
    } catch {
        // The service still knows the panels it was trained on by name.
        return { profiled: true, genePanelId: row.genePanelId };
    }
}

export async function fetchPatientPayloads(
    studyId: string,
    patientId: string,
    sampleId: string,
    apiBase = '/api'
): Promise<PatientPayloads> {
    const api = apiBase.replace(/\/$/, '');
    const study = encodeURIComponent(studyId);
    const sample = encodeURIComponent(sampleId);
    const patient = encodeURIComponent(patientId);

    const { mutation, cna } = await profiles(api, studyId);

    // Sample-level and patient-level attributes are separate endpoints and the
    // model needs both: cancer type and TMB are per sample, age and sex per
    // patient. Coverage comes from the gene-panel data of each profile.
    const [sampleClinical, patientClinical, mutationCoverage, cnaCoverage] =
        await Promise.all([
            json<ClinicalDatum[]>(`${api}/studies/${study}/samples/${sample}/clinical-data`),
            json<ClinicalDatum[]>(`${api}/studies/${study}/patients/${patient}/clinical-data`),
            coverageOf(api, mutation, sampleId),
            coverageOf(api, cna, sampleId),
        ]);

    // Without mutation data the service declines to score and says why, so
    // there is nothing to fetch. A failed mutation fetch still fails the tab.
    const mutations =
        mutation && mutationCoverage?.profiled !== false
            ? await json<RawAlteration[]>(
                  `${api}/molecular-profiles/${encodeURIComponent(
                      mutation.molecularProfileId
                  )}/mutations/fetch?projection=DETAILED`,
                  postBody(sampleId)
              )
            : [];

    // Copy-number data that is absent, or that could not be read, is sent as
    // missing. Sending an empty list would tell the model the tumour has no
    // copy-number changes, which nobody measured.
    let discreteCna: RawAlteration[] = [];
    let cnaCovered = cnaCoverage;
    if (cna && cnaCoverage?.profiled !== false) {
        try {
            discreteCna = await json<RawAlteration[]>(
                `${api}/molecular-profiles/${encodeURIComponent(
                    cna.molecularProfileId
                )}/discrete-copy-number/fetch` +
                    `?discreteCopyNumberEventType=ALL&projection=DETAILED`,
                postBody(sampleId)
            );
        } catch {
            cnaCovered = { profiled: false };
        }
    }

    // Reduced here, not at the call site, so there is exactly one place where
    // portal data can turn into a request body.
    const coverage: Coverage = {};
    if (mutationCoverage) coverage.mutations = mutationCoverage;
    if (cnaCovered) coverage.discrete_cna = cnaCovered;

    return {
        clinical_data: minimalClinical([...sampleClinical, ...patientClinical]),
        mutations: minimalAlterations(mutations),
        discrete_cna: minimalAlterations(discreteCna),
        coverage,
    };
}
