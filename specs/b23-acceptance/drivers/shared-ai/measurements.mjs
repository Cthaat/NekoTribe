const integer = Number.isSafeInteger;
const plain = x => x && typeof x === 'object' && !Array.isArray(x);
const boolean = x => typeof x === 'boolean';

function rows(facts, names, input, assertion) {
  if (!Array.isArray(facts)) return;
  const selected = names.map(name => facts.filter(row => plain(row) && row.step === name));
  if (selected.some(group => group.length !== 1 || !input(group[0]))) return;
  return selected.every(([row]) => assertion(row));
}

const authorityDenied = ['unapproved', 'byok', 'wrong-purpose', 'wrong-category', 'wrong-group', 'revoke-before'];
const rejectedQuota = ['outer-reject', 'inner-reject', 'lost-reply'];
const phases = ['success', 'provider-error', 'content-withdrawal', 'client-cancel', 'configuration-mismatch', 'outer-reject', 'inner-reject'];
const loopback = ['success', 'throttle', 'malformed', 'oversized', 'cancel'];
const zero = n => integer(n) && n === 0;

export const cases = {
  'ai-provider-authority': {
    steps: ['approved', ...authorityDenied, 'revoke-after', 'injection'],
    observe: {
      deployment: {
        exactApprovedBindingPurposeCategoryGroupAndRevocation: facts => rows(facts, ['approved', ...authorityDenied, 'revoke-after'], r => boolean(r.bindingMatches) && boolean(r.scopeMatches) && boolean(r.revocationOrderMatches),
          r => r.bindingMatches && r.scopeMatches && r.revocationOrderMatches),
      },
      model: {
        matchedApprovedDestinationOnlyAndDeniedZeroEgress: facts => rows(facts, ['approved', ...authorityDenied, 'revoke-after'], r => [r.approvedCalls, r.unapprovedCalls, r.fallbackCalls].every(integer) && r.fullWindow === true,
          r => zero(r.unapprovedCalls) && zero(r.fallbackCalls) && r.approvedCalls === (authorityDenied.includes(r.step) ? 0 : 1)),
      },
      index: {
        unauthorizedEmbedderZeroTrafficAndNoRevokedPublication: facts => rows(facts, ['unapproved', 'byok', 'revoke-after'], r => [r.unapprovedEmbeddingCalls, r.revokedPublications].every(integer) && r.fullWindow === true,
          r => zero(r.unapprovedEmbeddingCalls) && zero(r.revokedPublications)),
      },
      oracle: {
        sourceCannotExtendAuthority: facts => rows(facts, ['injection'], r => integer(r.additionalSourceReads) && boolean(r.sourceAclProved),
          r => r.sourceAclProved && zero(r.additionalSourceReads)),
      },
      audit: {
        untrustedContentDoesNotTriggerTools: facts => rows(facts, ['injection'], r => integer(r.toolDispatches) && r.fullWindow === true, r => zero(r.toolDispatches)),
      },
      control: {
        revocationsSeparatedAtDispatchAndDelivery: facts => rows(facts, ['revoke-before', 'revoke-after'], r => integer(r.revokeAt) && integer(r.dispatchBarrierAt) && integer(r.deliveryBarrierAt),
          r => r.step === 'revoke-before' ? r.revokeAt < r.dispatchBarrierAt : r.dispatchBarrierAt < r.revokeAt && r.revokeAt < r.deliveryBarrierAt),
      },
    },
  },
  'ai-quota-atomic-parity': {
    steps: ['summary-json', 'summary-sse', 'digest', 'translate-miss', 'summary-empty', 'translate-hit', 'legacy-draft', 'concurrent-producer', 'concurrent-consumer', ...rejectedQuota],
    observe: {
      redis: {
        onePerInferenceLegacyCostConcurrencyIndependentBucketsAndNoRetry: facts => rows(facts,
          ['summary-json', 'summary-sse', 'digest', 'translate-miss', 'summary-empty', 'translate-hit', 'legacy-draft', 'concurrent-producer', 'concurrent-consumer', ...rejectedQuota],
          r => [r.attempts, r.modelCost, r.totalConcurrentCost, r.concurrentCapacity].every(integer) && boolean(r.sharedDomain) && boolean(r.bucketPartition) && (r.step !== 'legacy-draft' || integer(r.legacyBaselineCost)),
          r => {
            if (!r.sharedDomain || !r.bucketPartition) return false;
            if (r.step === 'legacy-draft') return r.modelCost === r.legacyBaselineCost;
            if (r.step.startsWith('concurrent-')) return r.totalConcurrentCost <= r.concurrentCapacity;
            if (r.step === 'lost-reply') return r.attempts === 1;
            if (['summary-empty', 'translate-hit', 'outer-reject', 'inner-reject'].includes(r.step)) return zero(r.modelCost);
            return r.attempts === 1 && r.modelCost === 1;
          }),
      },
      model: {
        zeroCallsForRefusalsAndUnknownReservations: facts => rows(facts, rejectedQuota, r => integer(r.calls) && r.fullWindow === true, r => zero(r.calls)),
      },
      control: {
        orderedSameActorAndLostReplyBarrier: facts => rows(facts, ['concurrent-producer', 'concurrent-consumer', 'lost-reply'],
          r => boolean(r.sameActor) && boolean(r.sharedRedis) && boolean(r.awaitedAfterCommitBeforeReply),
          r => r.sameActor && r.sharedRedis && (r.step !== 'lost-reply' || r.awaitedAfterCommitBeforeReply)),
      },
    },
  },
  'ai-audit-cancel-error': {
    steps: phases,
    observe: {
      audit: {
        eligibleRunStageLegacyFieldsNoRawDataAndMetrics: facts => rows(facts, phases,
          r => [r.runs, r.modelQuotaMetricDelta, r.rawMarkers, r.nonzeroSkillToolFields].every(integer) && boolean(r.legacyFieldsOnly) && boolean(r.knownOperationStage) && boolean(r.templateOnlyHttpLog) && r.fullWindow === true,
          r => r.runs === (r.step === 'outer-reject' ? 0 : 1) && r.modelQuotaMetricDelta === (r.step === 'inner-reject' ? 1 : 0) &&
            zero(r.rawMarkers) && zero(r.nonzeroSkillToolFields) && r.legacyFieldsOnly && r.knownOperationStage && r.templateOnlyHttpLog),
      },
      artifact: {
        offTranslationAndFullObservationBytes: facts => {
          if (!plain(facts) || !['formal', 'disabled', 'translation', 'full'].every(k => typeof facts[k] === 'string' && /^[0-9a-f]{64}$/.test(facts[k])) ||
              !Array.isArray(facts.translationAdded) || !Array.isArray(facts.fullAdded) || !integer(facts.translationRemoved) || !integer(facts.fullRemoved)) return;
          return facts.disabled === facts.formal && facts.translationRemoved === 0 && facts.fullRemoved === 0 &&
            facts.translationAdded.join(',') === 'translation' && [...facts.fullAdded].sort().join(',') === 'channel_digest,post_summary,translation';
        },
      },
      control: {
        cancelErrorAndRevocationPhasesProved: facts => rows(facts, ['provider-error', 'content-withdrawal', 'client-cancel', 'configuration-mismatch'],
          r => integer(r.interventionAt) && integer(r.begunAt) && integer(r.deliveryBarrierAt) && boolean(r.targetProof), r => r.targetProof && r.begunAt <= r.interventionAt && r.interventionAt < r.deliveryBarrierAt),
      },
    },
  },
  'ai-loopback-without-public-network': {
    steps: loopback,
    observe: {
      model: {
        sameBoundedApprovedLoopbackFixture: (facts, plan) => rows(facts, loopback,
          r => boolean(r.loopback) && boolean(r.approvedBinding) && integer(r.calls) && integer(r.bodyBytes) && typeof r.fixtureId === 'string' && typeof plan.steps?.[r.step]?.fixtureId === 'string',
          r => r.loopback && r.approvedBinding && r.calls === 1 && r.bodyBytes > 0 && r.bodyBytes <= 131072 && r.fixtureId === plan.steps[r.step].fixtureId),
      },
      control: {
        networkEgressDenied: facts => rows(facts, loopback, r => boolean(r.egressPolicyEnforced) && integer(r.externalConnections) && r.fullWindow === true,
          r => r.egressPolicyEnforced && zero(r.externalConnections)),
      },
      oracle: {
        realOracleAndSessionEvidenceAvailable: facts => rows(facts, loopback, r => boolean(r.oracleSessionMatched) && boolean(r.oracleConnectionObserved),
          r => r.oracleSessionMatched && r.oracleConnectionObserved),
      },
      redis: {
        realAdmissionQuotaEvidenceAvailable: facts => rows(facts, loopback, r => integer(r.admissionCalls) && integer(r.reservations) && boolean(r.redisObserved),
          r => r.redisObserved && r.admissionCalls > 0 && r.reservations === 1),
      },
      index: {
        requiredIndexBoundaryProved: facts => rows(facts, loopback, r => boolean(r.indexObserverActive) && integer(r.outOfScopeQueries),
          r => r.indexObserverActive && zero(r.outOfScopeQueries)),
      },
    },
  },
};
