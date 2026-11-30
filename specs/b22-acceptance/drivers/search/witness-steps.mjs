// Minimum actual HTTP requests to which each independent measurement is bound.
export const WITNESS_STEPS = Object.freeze({
  sameAuthorizedFixture: ['mixed-first','mixed-next'],
  literalAndTimestampControls: ['literal-percent','literal-underscore','literal-backslash','unicode',
    'utc-bounds','offset-bounds','sender-and-range'],
  grantStateTransitions: ['public-nonmember','private-nonmember','awaiting-approval','approval-equality',
    'muted-continuous','left','rejoined-equality','banned','restored-equality','private-acl-lost',
    'private-acl-regrant-equality','direct-archived-a','direct-archived-b','direct-stranger-off-a',
    'direct-stranger-off-b','direct-soft-deleted-a','direct-soft-deleted-b','direct-owner-blocks-a',
    'direct-owner-blocks-b','direct-peer-blocks-a','direct-peer-blocks-b'],
  effectiveGrantLinked: ['approval-equality','muted-continuous','rejoined-equality','restored-equality',
    'private-acl-regrant-equality','grant-missing-channel','grant-missing-all','grant-missing-thread'],
  grantBoundaryLinked: ['approval-equality','rejoined-equality','restored-equality',
    'private-acl-regrant-equality','rejoined-old-root','restored-old-root','private-regrant-old-root'],
  separateHistoricalSources: ['clock-session-a-first','clock-session-a-next','clock-session-b-first',
    'clock-session-b-next','clock-missing-all','clock-proven-source','legacy-clock-missing','legacy-clock-missing-direct'],
  threeWriterClocksAndDestinations: ['clock-session-a-first','clock-session-a-next','clock-session-b-first',
    'clock-session-b-next','clock-missing-all','clock-proven-source'],
  singleReadSnapshot: ['zero-first','zero-next'],
  businessDml: ['zero-first','zero-next'],
  requestDdl: ['zero-first','zero-next'],
  authTouchSeparated: ['zero-first','zero-next'],
  readTierSaturated: ['read-tier-exhausted']
});
