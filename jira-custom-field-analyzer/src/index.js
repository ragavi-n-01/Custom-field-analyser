import Resolver from '@forge/resolver';
import { fetch } from '@forge/api';
import { kvs as storage } from '@forge/kvs';
import { invoke } from '@forge/events';
import api, { route } from '@forge/api';

const resolver = new Resolver();

// ─────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────
const ISSUE_TYPES = ['Bug', 'Story', 'Task', 'Sub-task', 'Feature'];
const BATCH_SIZE = 50;
const STORAGE_KEY_STATUS   = 'analysis_status';
const STORAGE_KEY_RESULT   = 'analysis_result';
const STORAGE_KEY_PROGRESS = 'analysis_progress';

const ANALYSIS_CRITERIA = `
You are a Jira custom field governance expert. Analyze each custom field based on these 10 criteria:

1. NAMING CONVENTION: Does the field follow a clear, consistent naming convention? (PascalCase, no special chars, descriptive)
2. REUSABILITY: Is the field likely reusable across multiple projects or is it too project-specific?
3. REDUNDANCY: Does the field appear to duplicate another standard Jira field or another custom field?
4. CONTEXT SCOPE: Is the field properly scoped (not applied to every project/issue type unnecessarily)?
5. FIELD TYPE APPROPRIATENESS: Is the field type (text, select, date, etc.) appropriate for the data it captures?
6. BUSINESS VALUE: Does the field name suggest clear business value or reporting purpose?
7. CLEANUP CANDIDATE: Should this field be considered for cleanup/deprecation based on its name?
8. REQUIRED FIELD JUSTIFICATION: If required, is there a clear reason why it should be mandatory?
9. GOVERNANCE COMPLIANCE: Does the field follow enterprise governance standards?
10. OVERALL QUALITY: Overall quality score considering all factors above.

For each field, respond with a JSON array where each item has:
- fieldId: the field ID
- fieldName: the field name
- score: number 1-10 (10 = excellent)
- issues: array of specific issues found (empty array if none)
- recommendation: one of "keep", "review", "cleanup", "rename"
- reason: brief explanation (max 100 chars)

Return ONLY valid JSON array, no markdown, no explanation.
`;

// ─────────────────────────────────────────────
// RESOLVER HANDLERS (called from UI via invoke)
// ─────────────────────────────────────────────

resolver.define('startAnalysis', async ({ payload }) => {
  const { confluenceSpaceKey, confluencePageTitle, uploadToConfluence } = payload;

  // Reset state
  await storage.set(STORAGE_KEY_STATUS,   'queued');
  await storage.set(STORAGE_KEY_PROGRESS, { percent: 0, message: 'Queued for processing...' });
  await storage.set(STORAGE_KEY_RESULT,   null);

  // Push event to the queue
  await invoke('analysis-queue', {
    confluenceSpaceKey,
    confluencePageTitle: confluencePageTitle || 'Jira Custom Field Analysis',
    uploadToConfluence: !!uploadToConfluence
  });

  return { success: true, message: 'Analysis started' };
});

resolver.define('getStatus', async () => {
  const status   = (await storage.get(STORAGE_KEY_STATUS))   || 'idle';
  const progress = (await storage.get(STORAGE_KEY_PROGRESS)) || { percent: 0, message: '' };
  const result   = (await storage.get(STORAGE_KEY_RESULT))   || null;
  return { status, progress, result };
});

resolver.define('getConfluenceSpaces', async () => {
  try {
    console.log('Fetching Confluence spaces for user...');
    const response = await api.asUser().requestConfluence(
      route`/wiki/rest/api/space?limit=50&type=global`,
      { headers: { Accept: 'application/json' } }
    );
    console.log(response)
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Confluence space load failed: ${response.status} ${errorText}`);
    }
    const data = await response.json();
    return { spaces: data.results || [] };
  } catch (err) {
    console.error('getConfluenceSpaces error:', err);
    return { spaces: [], error: err.message };
  }
});

export const handler = resolver.getDefinitions();

// ─────────────────────────────────────────────
// QUEUE WORKER (runs background analysis)
// ─────────────────────────────────────────────

export async function queueWorker(event) {
  const { confluenceSpaceKey, confluencePageTitle, uploadToConfluence } = event.payload;

  try {
    await setStatus('running');
    await setProgress(5, 'Fetching custom fields from Jira...');

    // 1. Fetch all custom fields
    const allFields = await fetchAllCustomFields();
    if (!allFields.length) {
      await setProgress(100, 'No custom fields found.');
      await setStatus('done');
      await storage.set(STORAGE_KEY_RESULT, {
        fields: [],
        byIssueType: {},
        confluencePage: null,
        generatedAt: new Date().toISOString(),
        totalFields: 0
      });
      return;
    }

    await setProgress(15, `Found ${allFields.length} custom fields. Fetching projects...`);

    // 2. Map fields to issue types
    const fieldsByIssueType = await mapFieldsToIssueTypes(allFields);
    await setProgress(30, 'Sending fields to AI for analysis...');

    // 3. Get OpenAI API key from Forge env
    const openaiApiKey = process.env.OPENAI_API_KEY;
    if (!openaiApiKey) {
      throw new Error(
        'OPENAI_API_KEY not set. Run: forge variables set --encrypt OPENAI_API_KEY <your-key>'
      );
    }

    // 4. Analyze in batches via GPT-4o
    const analysisMap = await analyzeFieldsWithAI(allFields, openaiApiKey);
    await setProgress(75, 'Processing results...');

    // 5. Build enriched result set
    const enrichedFields = buildEnrichedFields(allFields, fieldsByIssueType, analysisMap);
    await setProgress(85, 'Building result data...');

    let confluencePageUrl = null;

    // 6. Optionally upload to Confluence
    if (uploadToConfluence && confluenceSpaceKey) {
      await setProgress(90, 'Uploading report to Confluence...');
      confluencePageUrl = await uploadConfluencePage(
        confluenceSpaceKey,
        confluencePageTitle,
        enrichedFields
      );
    }

    // 7. Persist final result
    await storage.set(STORAGE_KEY_RESULT, {
      fields: enrichedFields,
      byIssueType: groupByIssueType(enrichedFields),
      confluencePage: confluencePageUrl,
      generatedAt: new Date().toISOString(),
      totalFields: allFields.length
    });

    await setProgress(100, 'Analysis complete!');
    await setStatus('done');

  } catch (err) {
    console.error('Queue worker error:', err);
    await setStatus('error');
    await setProgress(0, `Error: ${err.message}`);
  }
}

// ─────────────────────────────────────────────
// HELPER: FETCH CUSTOM FIELDS
// Note: Jira /rest/api/3/field returns ALL fields in one call (no pagination).
// ─────────────────────────────────────────────

async function fetchAllCustomFields() {
  const response = await api.asApp().requestJira(
    route`/rest/api/3/field`,
    { headers: { Accept: 'application/json' } }
  );

  if (!response.ok) {
    throw new Error(`Failed to fetch fields: ${response.status}`);
  }

  const data = await response.json();

  return data
    .filter(f => f.custom === true)
    .map(f => ({
      id: f.id,
      name: f.name,
      type: f.schema?.type || 'unknown',
      custom: f.custom,
      clauseNames: f.clauseNames || [],
      schema: f.schema || {}
    }));
}

// ─────────────────────────────────────────────
// HELPER: MAP FIELDS TO ISSUE TYPES
// ─────────────────────────────────────────────

async function mapFieldsToIssueTypes(fields) {
  // Initialise sets per issue type
  const result = {};
  for (const issueType of ISSUE_TYPES) {
    result[issueType] = new Set();
  }

  try {
    // 1. Fetch all projects (paginated)
    const projectIds = [];
    let startAt = 0;

    while (true) {
      const resp = await api.asApp().requestJira(
        route`/rest/api/3/project/search?startAt=${startAt}&maxResults=50`,
        { headers: { Accept: 'application/json' } }
      );
      if (!resp.ok) break;
      const data = await resp.json();
      const projects = data.values || [];
      projectIds.push(...projects.map(p => p.id));
      if (data.isLast || projects.length === 0) break;
      startAt += projects.length;
    }

    // 2. For a sample of projects, fetch issue-type → field mappings
    for (const projectId of projectIds.slice(0, 20)) {
      try {
        const itResp = await api.asApp().requestJira(
          route`/rest/api/3/issue/createmeta/${projectId}/issuetypes`,
          { headers: { Accept: 'application/json' } }
        );
        if (!itResp.ok) continue;
        const itData = await itResp.json();

        for (const issueType of (itData.issueTypes || [])) {
          const matchedType = ISSUE_TYPES.find(t =>
            issueType.name?.toLowerCase().includes(t.toLowerCase())
          );
          if (!matchedType) continue;

          const fResp = await api.asApp().requestJira(
            route`/rest/api/3/issue/createmeta/${projectId}/issuetypes/${issueType.id}`,
            { headers: { Accept: 'application/json' } }
          );
          if (!fResp.ok) continue;
          const fData = await fResp.json();

          for (const [fieldId, fieldMeta] of Object.entries(fData.fields || {})) {
            if (fieldId.startsWith('customfield_')) {
              result[matchedType].add(JSON.stringify({
                id: fieldId,
                required: fieldMeta.required || false
              }));
            }
          }
        }
      } catch (projectErr) {
        // Skip individual project errors — don't abort the whole run
        console.warn(`Skipping project ${projectId}:`, projectErr.message);
      }
    }
  } catch (e) {
    console.warn('Could not map fields to issue types:', e.message);
  }

  // Convert Sets to plain arrays of parsed objects
  const final = {};
  for (const issueType of ISSUE_TYPES) {
    final[issueType] = [...result[issueType]].map(s => JSON.parse(s));
  }
  return final;
}

// ─────────────────────────────────────────────
// HELPER: AI ANALYSIS (batched GPT-4o calls)
// ─────────────────────────────────────────────

async function analyzeFieldsWithAI(fields, apiKey) {
  const analysisMap = {};
  const batches = [];

  for (let i = 0; i < fields.length; i += BATCH_SIZE) {
    batches.push(fields.slice(i, i + BATCH_SIZE));
  }

  for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
    const batch = batches[batchIdx];
    const percent = 30 + Math.round((batchIdx / batches.length) * 45);
    await setProgress(percent, `Analyzing batch ${batchIdx + 1} of ${batches.length}...`);

    const fieldList = batch.map(f => ({
      fieldId: f.id,
      fieldName: f.name,
      fieldType: f.type,
      schema: f.schema
    }));

    try {
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          max_tokens: 4096,
          temperature: 0.2,
          messages: [
            { role: 'system', content: ANALYSIS_CRITERIA },
            {
              role: 'user',
              content: `Analyze these Jira custom fields:\n${JSON.stringify(fieldList, null, 2)}`
            }
          ]
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`OpenAI API error ${response.status}: ${errText}`);
      }

      const data = await response.json();
      const content = data.choices?.[0]?.message?.content || '[]';

      // Strip markdown code fences if GPT wraps its response
      const cleaned = content.replace(/```json|```/g, '').trim();
      const results = JSON.parse(cleaned);

      for (const r of results) {
        analysisMap[r.fieldId] = r;
      }
    } catch (e) {
      console.error(`Batch ${batchIdx + 1} AI error:`, e.message);
      // Provide fallback scores so the rest of the run is not blocked
      for (const f of batch) {
        analysisMap[f.id] = {
          fieldId: f.id,
          fieldName: f.name,
          score: 5,
          issues: ['AI analysis failed for this batch'],
          recommendation: 'review',
          reason: 'AI analysis could not be completed'
        };
      }
    }
  }

  return analysisMap;
}

// ─────────────────────────────────────────────
// HELPER: BUILD ENRICHED FIELD LIST
// ─────────────────────────────────────────────

function buildEnrichedFields(fields, fieldsByIssueType, analysisMap) {
  return fields.map(field => {
    const ai = analysisMap[field.id] || {};
    const issueTypeInfo = {};

    for (const issueType of ISSUE_TYPES) {
      const match = fieldsByIssueType[issueType]?.find(f => f.id === field.id);
      issueTypeInfo[issueType] = {
        present:  !!match,
        required: match?.required || false
      };
    }

    return {
      id:             field.id,
      name:           field.name,
      type:           field.type,
      schema:         field.schema,
      issueTypes:     issueTypeInfo,
      score:          ai.score          || 5,
      issues:         ai.issues         || [],
      recommendation: ai.recommendation || 'review',
      reason:         ai.reason         || 'No analysis available'
    };
  });
}

// ─────────────────────────────────────────────
// HELPER: GROUP ENRICHED FIELDS BY ISSUE TYPE
// ─────────────────────────────────────────────

function groupByIssueType(fields) {
  const grouped = {};
  for (const issueType of ISSUE_TYPES) {
    grouped[issueType] = fields
      .filter(f => f.issueTypes[issueType]?.present)
      .map(f => ({
        ...f,
        requiredForType: f.issueTypes[issueType]?.required || false
      }));
  }
  return grouped;
}

// ─────────────────────────────────────────────
// HELPER: CONFLUENCE UPLOAD
// ─────────────────────────────────────────────

async function uploadConfluencePage(spaceKey, title, fields) {
  const html = buildConfluenceHTML(fields);

  // Check if a page with this title already exists in the space
  const searchResp = await api.asUser().requestConfluence(
    route`/wiki/rest/api/content?spaceKey=${spaceKey}&title=${encodeURIComponent(title)}&type=page`,
    { headers: { Accept: 'application/json' } }
  );
  if (!searchResp.ok) {
    const errorText = await searchResp.text();
    throw new Error(`Confluence page search failed: ${searchResp.status} ${errorText}`);
  }
  const searchData = await searchResp.json();
  const existing = searchData.results?.[0];

  let pageResp;

  if (existing) {
    // Update existing page — bump version number
    const newVersion = (existing.version?.number || 1) + 1;
    pageResp = await api.asUser().requestConfluence(
      route`/wiki/rest/api/content/${existing.id}`,
      {
        method: 'PUT',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: { number: newVersion },
          title,
          type: 'page',
          body: { storage: { value: html, representation: 'storage' } }
        })
      }
    );
  } else {
    // Create new page
    pageResp = await api.asUser().requestConfluence(
      route`/wiki/rest/api/content`,
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'page',
          title,
          space: { key: spaceKey },
          body: { storage: { value: html, representation: 'storage' } }
        })
      }
    );
  }

  if (!pageResp.ok) {
    const errText = await pageResp.text();
    throw new Error(`Confluence page save failed: ${pageResp.status} ${errText}`);
  }

  const pageData = await pageResp.json();
  const links = pageData._links || {};
  const base  = links.base  || '';
  const webui = links.webui || `/wiki/spaces/${spaceKey}/pages/${pageData.id}`;
  return `${base}${webui}`;
}

function buildConfluenceHTML(fields) {
  const rows = fields.map(f => `
    <tr>
      <td>${escapeHtml(f.name)}</td>
      <td>${escapeHtml(f.id)}</td>
      <td>${escapeHtml(f.type)}</td>
      <td>${f.score}/10</td>
      <td>${escapeHtml(f.recommendation)}</td>
      <td>${escapeHtml(f.reason)}</td>
      <td>${ISSUE_TYPES.filter(t => f.issueTypes[t]?.present).join(', ')}</td>
    </tr>`).join('');

  return `
    <h2>Jira Custom Field Analysis Report</h2>
    <p>Generated: ${new Date().toISOString()} | Total Fields: ${fields.length}</p>
    <table>
      <thead>
        <tr>
          <th>Field Name</th>
          <th>Field ID</th>
          <th>Type</th>
          <th>Score</th>
          <th>Recommendation</th>
          <th>AI Reason</th>
          <th>Issue Types</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g,  '&lt;')
    .replace(/>/g,  '&gt;')
    .replace(/"/g,  '&quot;');
}

// ─────────────────────────────────────────────
// STORAGE SHORTCUTS
// ─────────────────────────────────────────────

async function setStatus(status) {
  await storage.set(STORAGE_KEY_STATUS, status);
}

async function setProgress(percent, message) {
  await storage.set(STORAGE_KEY_PROGRESS, { percent, message });
}
