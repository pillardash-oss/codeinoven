/**
 * The application agent tools' names and the corrective spec prompt, kept apart
 * from the schemas and the catalog in `agent-tools.ts`, which is assembled when
 * its module loads. Code that only names a tool imports from here, so the
 * renderer's startup bundle does not carry every tool schema.
 */
/** Stable application-facing name for the canonical specification contract. */
export const ENGINEERING_SPEC_TOOL_NAME = 'engineering_spec'
export const BRAINSTORM_DOCUMENT_TOOL_NAME = 'cio_brainstorm_doc'
export const PRODUCT_REQUIREMENTS_DOCUMENT_TOOL_NAME = 'cio_prd'
export const ASSIGNMENT_PLAN_TOOL_NAME = 'cio_assignment'
export const FEATURE_AUDIT_TOOL_NAME = 'request_audit'
export const AUDIT_REPORT_TOOL_NAME = 'audit_report'
export const PROPOSE_MEMORY_TOOL_NAME = 'cio_propose_memory'
export const GET_MEMORIES_TOOL_NAME = 'cio_get_memories'

/** Corrective request sent when a planning agent returned prose instead of the contract. */
export const ENGINEERING_SPEC_REQUEST_PROMPT =
  `YOU MUST USE THE ${ENGINEERING_SPEC_TOOL_NAME} TOOL TO DEFINE THE SPEC, ` +
  'NOT A GENERIC TEXT RESPONSE. ENSURE YOU FOLLOW THE INSTRUCTIONS TO THE LETTER.'
