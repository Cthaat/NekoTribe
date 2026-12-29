// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'arb_localizations.dart';

// ignore_for_file: type=lint

/// The translations for English (`en`).
class ArbLocalizationsEn extends ArbLocalizations {
  ArbLocalizationsEn([String locale = 'en']) : super(locale);

  @override
  String get draftDiscardLocal => 'Discard local draft';

  @override
  String get draftConfirmDiscardLocal =>
      'Clear the editor text and this device’s local draft?';

  @override
  String get draftDiscardLocalError =>
      'Could not remove the local draft from this device.';

  @override
  String get postMarkdownOption => 'Markdown long-form post';

  @override
  String get postMarkdownBody => 'Markdown body';

  @override
  String postMarkdownBytes({required String maximum, required String used}) {
    return '$used / $maximum bytes';
  }

  @override
  String get postMarkdownInvalid => 'Enter a Markdown body up to 16,384 bytes.';

  @override
  String get postMarkdownTooLong => 'The Markdown body exceeds 16,384 bytes.';

  @override
  String get postMarkdownLinkFailed => 'Could not open the link.';

  @override
  String get profilePinLabel => 'Pinned to profile';

  @override
  String get profilePinSet => 'Pin to profile';

  @override
  String get profilePinClear => 'Unpin from profile';

  @override
  String get draftTitle => 'Cloud drafts';

  @override
  String get draftBlank => 'Blank draft';

  @override
  String get draftEmpty => 'No cloud drafts';

  @override
  String get draftMore => 'Load more drafts';

  @override
  String get draftRefresh => 'Refresh drafts';

  @override
  String get draftSave => 'Save cloud draft';

  @override
  String get draftSaved => 'Draft saved';

  @override
  String get draftDelete => 'Delete draft';

  @override
  String get draftConfirmDelete =>
      'Delete this draft and cancel any scheduled publication?';

  @override
  String get draftSchedule => 'Schedule post';

  @override
  String get draftUnschedule => 'Cancel schedule';

  @override
  String get draftPublish => 'Publish draft now';

  @override
  String get draftOpenPost => 'View published post';

  @override
  String get draftStatusDraft => 'Draft';

  @override
  String get draftStatusScheduled => 'Scheduled';

  @override
  String get draftStatusFailed => 'Publication failed';

  @override
  String get draftStatusPublished => 'Published';

  @override
  String get draftErrorPermissionDenied => 'Account or group permission denied';

  @override
  String get draftErrorContentUnavailable =>
      'Content, attachments, or poll unavailable';

  @override
  String get draftConfirmSave =>
      'Saving clears the current scheduled publication.';

  @override
  String draftConfirmSchedule({required String date}) {
    return 'Schedule this draft to publish on $date.';
  }

  @override
  String get draftConfirmPublish => 'Publish this draft as a post now.';

  @override
  String get draftInvalid =>
      'Check the content and location lengths, Markdown body, and poll options.';

  @override
  String get draftNotPublishable =>
      'Add publishable content and check the poll deadline.';

  @override
  String get draftFutureDate => 'Choose a future publication time.';

  @override
  String get draftBeforePoll =>
      'The posting time must precede the poll deadline.';

  @override
  String draftAttachment({required String id}) {
    return 'Uploaded attachment $id';
  }

  @override
  String get pollAttach => 'Add poll';

  @override
  String get pollLoading => 'Loading poll…';

  @override
  String pollOption({required String number}) {
    return 'Option $number';
  }

  @override
  String get pollAddOption => 'Add option';

  @override
  String get pollRemoveLastOption => 'Remove last option';

  @override
  String get pollMultiple => 'Allow multiple choices';

  @override
  String get pollInvalidOptions =>
      'Enter 2–6 distinct options, up to 240 bytes each.';

  @override
  String get pollInvalidDeadline => 'Choose a future closing time.';

  @override
  String pollClosesAt({required String date}) {
    return 'Closes $date';
  }

  @override
  String pollClosedAt({required String date}) {
    return 'Closed $date';
  }

  @override
  String pollBallots({required String count}) {
    return '$count ballots';
  }

  @override
  String pollOptionResults({required String count, required String percent}) {
    return '$count votes · $percent';
  }

  @override
  String get pollSingleChoice => 'Single choice';

  @override
  String get pollMultipleChoice => 'Multiple choices';

  @override
  String get pollYourChoice => 'Your choice';

  @override
  String get pollVote => 'Submit vote';

  @override
  String get pollVoteConflict =>
      'This poll is closed or you have already voted.';

  @override
  String get moderationAppealsStatusAll => 'All appeals';

  @override
  String get moderationAppealsStatusPending => 'Pending';

  @override
  String get moderationAppealsStatusApproved => 'Approved';

  @override
  String get moderationAppealsStatusRejected => 'Rejected';

  @override
  String get moderationAppealsHandled =>
      'This appeal has already been handled. The list was refreshed.';

  @override
  String get moderationAppealsReplyTooLong =>
      'Replies must be at most 2,000 bytes.';

  @override
  String get moderationAppealsLoadMore => 'Load more appeals';

  @override
  String get accountStatementsAppealPending => 'An appeal is already pending.';

  @override
  String get accountStatementsLoadMore => 'Load more statements';

  @override
  String get accountStatementsAppealTooLong =>
      'Appeal text must be at most 2,000 bytes';

  @override
  String get accountStatementsActions => 'Statement actions';

  @override
  String get accountStatementsMarkRead => 'Mark as read';

  @override
  String get accountStatementsMarkUnread => 'Mark as unread';

  @override
  String get accountStatementsResolve => 'Resolve';

  @override
  String get accountStatementsDismiss => 'Dismiss';

  @override
  String get accountStatementsStatusAll => 'All statuses';

  @override
  String get accountStatementsStatusUnread => 'Unread';

  @override
  String get accountStatementsStatusRead => 'Read';

  @override
  String get accountStatementsStatusResolved => 'Resolved';

  @override
  String get accountStatementsStatusDismissed => 'Dismissed';

  @override
  String get accountStatementsStatusAppealed => 'Appealed';

  @override
  String get accountStatementsTypeAll => 'All types';

  @override
  String get accountStatementsTypeInfo => 'Information';

  @override
  String get accountStatementsTypeWarning => 'Warning';

  @override
  String get accountStatementsTypeStrike => 'Strike';

  @override
  String get accountStatementsTypeSuspension => 'Suspension';

  @override
  String get searchGlobal => 'Search all';

  @override
  String get searchSessionChanged =>
      'Your session changed. Go back to start a new search.';

  @override
  String get searchPosts => 'Posts';

  @override
  String get searchUsers => 'Users';

  @override
  String get searchRecommendedUsers => 'Recommended users';

  @override
  String get searchNoRecommendations => 'No recommendations right now';

  @override
  String get searchNoUsers => 'No matching users';

  @override
  String get searchLoadMoreUsers => 'Load more users';

  @override
  String get searchRecent => 'Recent searches';

  @override
  String get searchClearRecent => 'Clear';

  @override
  String get searchClearQuery => 'Clear search query';

  @override
  String get accountViewProfile => 'View profile';

  @override
  String get accountShortcuts => 'Shortcuts';

  @override
  String get accountShortcutPosts => 'Posts';

  @override
  String get accountShortcutLikes => 'Likes';

  @override
  String get accountShortcutBookmarks => 'Bookmarks';

  @override
  String get accountShortcutGroups => 'Groups';

  @override
  String get accountShortcutWriting => 'AI Writing';

  @override
  String get accountShortcutKnowledge => 'AI Knowledge';

  @override
  String get accountShortcutAnalytics => 'Analytics';

  @override
  String get accountShortcutModeration => 'Moderation';

  @override
  String get appearancePreviewTitle => 'Live Preview';

  @override
  String get appearancePreviewSampleName => 'Mikan';

  @override
  String get appearancePreviewSampleMsg =>
      'Tap a color swatch below to preview live';

  @override
  String get appearanceStudioEngineImpeller => 'Impeller Optical Shader';

  @override
  String get appearanceStudioBadge => 'Glass';

  @override
  String get appearanceStudioTabOptics => 'Optics';

  @override
  String get appearanceStudioTabPhysics => 'Physics';

  @override
  String get appearanceStudioClearAction => 'Clear Glass';

  @override
  String get appearanceStudioTintedAction => 'Tinted Glass';

  @override
  String get appearanceStudioSlideLabel => 'Slide to preview confirm';

  @override
  String get appearanceStudioSlideSuccess => 'Confirmed';

  @override
  String get appearanceMotionFeelTitle => 'Motion feel curve';

  @override
  String get appearanceMotionFeelDesc =>
      'Globally tune spring physics across sliding controls, rolling counters, table guidance, and disclosures.';

  @override
  String get appearanceMotionFeelCrisp => 'Crisp & direct';

  @override
  String get appearanceMotionFeelCrispTag => 'High damping';

  @override
  String get appearanceMotionFeelCrispDesc =>
      'Fast launch with zero settle tail — tuned like Linear and Vercel tools.';

  @override
  String get appearanceMotionFeelSilky => 'Silky & fluid';

  @override
  String get appearanceMotionFeelSilkyTag => 'Default';

  @override
  String get appearanceMotionFeelSilkyDesc =>
      'Immediate response with a smooth deceleration — inspired by Family and Apple.';

  @override
  String get appearanceMotionFeelSpringy => 'Lively tactile';

  @override
  String get appearanceMotionFeelSpringyTag => 'Subtle bounce';

  @override
  String get appearanceMotionFeelSpringyDesc =>
      'Restrained ~3% tactile settle that feels responsive during rapid reversals.';

  @override
  String get appearanceMotionFeelTryHint =>
      'Live check: tap tabs below to feel the active global spring curve';

  @override
  String get appearanceMotionFeelSample1 => 'Writing';

  @override
  String get appearanceMotionFeelSample2 => 'Own Key';

  @override
  String get appearanceMotionFeelSample3 => 'Self-host';

  @override
  String get proPricingTitle => 'Plans for AI writing & resources';

  @override
  String get proPricingSubtitle =>
      'Core writing and community tools are free to use. Connect your own API key for higher volume with zero platform markup.';

  @override
  String get proPricingModePersonal => 'Personal';

  @override
  String get proPricingModeSelfHost => 'Self-hosted';

  @override
  String get proPricingMotionLink => 'Adjust global motion feel';

  @override
  String get proPricingFreeName => 'Free';

  @override
  String get proPricingFreeTagline =>
      'For daily posts, community reading, and light writing.';

  @override
  String get proPricingFreePrice => '\$0';

  @override
  String get proPricingFreeNote =>
      'Includes shared AI quota window, ready right away';

  @override
  String get proPricingFreeCta => 'Open AI Writing';

  @override
  String get proPricingFreeF0 =>
      'Shared AI writing quota (draft, polish, tag suggestions, discussion summary)';

  @override
  String get proPricingFreeF1 =>
      'AI knowledge Q&A with streaming multi-turn draft history';

  @override
  String get proPricingFreeF2 =>
      'Full community posts, groups, and direct messaging';

  @override
  String get proPricingFreeF3 =>
      'Standard media uploads and paginated conversation history';

  @override
  String get proPricingFreeF4 =>
      'Export your posts and bookmarks anytime (JSON / Markdown)';

  @override
  String get proPricingByokName => 'Own Key';

  @override
  String get proPricingByokBadge => 'Recommended';

  @override
  String get proPricingByokTagline =>
      'For regular writers connecting their own model provider.';

  @override
  String get proPricingByokPrice => '\$0';

  @override
  String get proPricingByokUnit => 'platform fee';

  @override
  String get proPricingByokNote => 'Pay your provider directly, zero markup';

  @override
  String get proPricingByokCta => 'Configure AI Provider';

  @override
  String get proPricingByokInherit => 'Everything in Free, plus:';

  @override
  String get proPricingByokF0 =>
      'Quota and rate limits depend on your own provider, not the shared window';

  @override
  String get proPricingByokF1 =>
      'Built-in presets for DeepSeek, SiliconFlow, OpenRouter, Gemini, Ollama, OpenAI';

  @override
  String get proPricingByokF2 =>
      'Works with any custom OpenAI-compatible endpoint and model name';

  @override
  String get proPricingByokF3 =>
      'API key encrypted on the server; verify connection or remove anytime';

  @override
  String get proPricingByokF4 =>
      'Drafts remain private for your review and are never auto-published';

  @override
  String get proPricingProName => 'Pro Managed';

  @override
  String get proPricingProBadge => 'Planned';

  @override
  String get proPricingProTagline =>
      'For long-term writers who prefer managed quota without API keys.';

  @override
  String get proPricingProPrice => 'Coming soon';

  @override
  String get proPricingProNote =>
      'Online billing is not live yet — no charges apply';

  @override
  String get proPricingProCta => 'View live usage below';

  @override
  String get proPricingProInherit => 'Everything in Free, plus:';

  @override
  String get proPricingProF0 =>
      'Higher managed AI writing and sentiment analysis quota window';

  @override
  String get proPricingProF1 =>
      'No API key setup — use site-managed inference nodes directly';

  @override
  String get proPricingProF2 =>
      'Higher media upload allowance and extended history retention';

  @override
  String get proPricingProF3 =>
      'Detailed resource statements and historical quota logs';

  @override
  String get proPricingProF4 =>
      'Use Own Key today with zero waiting while Pro is prepared';

  @override
  String get proPricingSelfSoloName => 'Personal Self-Host';

  @override
  String get proPricingSelfSoloBadge => 'Open source';

  @override
  String get proPricingSelfSoloTagline =>
      'Keep your writing, database, and local models on your own hardware.';

  @override
  String get proPricingSelfSoloPrice => '\$0';

  @override
  String get proPricingSelfSoloNote =>
      'Run via Docker Compose or source directly from the repository';

  @override
  String get proPricingSelfSoloCta => 'Open AI Provider settings';

  @override
  String get proPricingSelfSoloF0 =>
      'Connect local Ollama models or any OpenAI-compatible endpoint out of the box';

  @override
  String get proPricingSelfSoloF1 =>
      'Hot-swap writing, knowledge, and moderation models via AI_MODEL_CONFIG_FILE';

  @override
  String get proPricingSelfSoloF2 =>
      'Supports SQLite, Oracle, and local storage paths';

  @override
  String get proPricingSelfSoloF3 =>
      'Zero third-party tracking; full ownership of posts and drafts';

  @override
  String get proPricingSelfTeamName => 'Group / Community Instance';

  @override
  String get proPricingSelfTeamBadge => 'Multi-backend';

  @override
  String get proPricingSelfTeamTagline =>
      'For independent communities, classes, or small teams hosting their own space.';

  @override
  String get proPricingSelfTeamPrice => 'Free & open';

  @override
  String get proPricingSelfTeamNote =>
      'Choose from Nuxt, Go, or Rust contract-aligned backends';

  @override
  String get proPricingSelfTeamCta => 'Open account settings';

  @override
  String get proPricingSelfTeamInherit =>
      'Everything in Personal Self-Host, plus:';

  @override
  String get proPricingSelfTeamF0 =>
      'Three backends share one OpenAPI v2 contract for smooth migration';

  @override
  String get proPricingSelfTeamF1 =>
      'Configure custom shared AI quota windows and rate limits per instance';

  @override
  String get proPricingSelfTeamF2 =>
      'Controlled AI skill publishing and community moderation console';

  @override
  String get proPricingSelfTeamF3 =>
      'Works with Web, Android, and Windows desktop clients';

  @override
  String get proPricingUsageTitle => 'Live account usage';

  @override
  String get proPricingUsageSubtitle =>
      'Read directly from your account usage endpoint so you can decide based on real numbers.';

  @override
  String get proPricingUsageRefresh => 'Refresh usage';

  @override
  String get proPricingUsageRefreshing => 'Syncing…';

  @override
  String get proPricingUsageRefreshed => 'Up to date';

  @override
  String get proPricingUsageExportTitle => 'Export personal data';

  @override
  String get proPricingUsageExportDesc =>
      'Download your posts and visible bookmark references anytime — no paid plan required.';

  @override
  String get proPricingUsageExportJson => 'Export JSON';

  @override
  String get proPricingUsageExportMd => 'Export Markdown';

  @override
  String get proPricingUsageExporting => 'Preparing…';

  @override
  String get proPricingUsageExported => 'Download started';

  @override
  String get proPricingUsageQuotaUnit => 'units';

  @override
  String proPricingUsageQuotaWindow({required String seconds}) {
    return 'Resets every $seconds s';
  }

  @override
  String proPricingUsageMediaFiles({required String files}) {
    return '$files files';
  }

  @override
  String get proPricingUsageConversationsUnit => 'threads';

  @override
  String get proPricingUsageLoginHint =>
      'Sign in to view your live AI quota window and export personal data here.';

  @override
  String get proPricingCompareTitle => 'Full capability comparison';

  @override
  String get proPricingCompareSubtitle =>
      'Tap any plan column header to lock focus across rows. Every entry reflects current live behavior.';

  @override
  String get proPricingCompareFeatureCol => 'Capability';

  @override
  String get proPricingCompareColFree => 'Free';

  @override
  String get proPricingCompareColByok => 'Own Key (BYOK)';

  @override
  String get proPricingCompareColPro => 'Pro (Planned)';

  @override
  String get proPricingCompareGWriting => 'AI writing & knowledge';

  @override
  String get proPricingCompareW0 =>
      'Writing modes (draft / polish / tags / summary)';

  @override
  String get proPricingCompareW1 =>
      'Streaming generation & multi-turn draft recovery';

  @override
  String get proPricingCompareW2 => 'AI knowledge Q&A';

  @override
  String get proPricingCompareGQuota => 'Quota & model providers';

  @override
  String get proPricingCompareQ0 => 'Available request allowance';

  @override
  String get proPricingCompareQ0Free => 'Shared rolling window';

  @override
  String get proPricingCompareQ0Byok => 'Set by your provider';

  @override
  String get proPricingCompareQ0Pro => 'Higher managed window (planned)';

  @override
  String get proPricingCompareQ1 => 'Custom endpoints & local Ollama';

  @override
  String get proPricingCompareQ1Byok => '7 presets + custom URL';

  @override
  String get proPricingCompareQ1Pro => 'Managed + custom';

  @override
  String get proPricingCompareQ2 => 'Platform fee';

  @override
  String get proPricingCompareQ2Byok => '\$0 (zero markup)';

  @override
  String get proPricingCompareQ2Pro => 'Not yet open for billing';

  @override
  String get proPricingCompareGPrivacy => 'Data ownership & privacy';

  @override
  String get proPricingCompareP0 => 'Export personal data (JSON / Markdown)';

  @override
  String get proPricingCompareP0Val => 'Anytime';

  @override
  String get proPricingCompareP1 => 'Server-side encrypted personal API key';

  @override
  String get proPricingCompareP1Val => 'Encrypted, removable anytime';

  @override
  String get proPricingCompareP2 => 'Auto-publishing writing drafts';

  @override
  String get proPricingCompareP2Val => 'Never (private review only)';

  @override
  String get proPricingCompareYes => 'Included';

  @override
  String get proPricingFaqTitle => 'Common questions';

  @override
  String get proPricingFaqQ0 =>
      'Does connecting my own API key incur platform markup or plaintext storage?';

  @override
  String get proPricingFaqA0 =>
      'No markup and zero cut. Keys added in AI Provider settings are encrypted on the server, used solely to forward your own writing and Q&A requests, and can be tested or removed at any time.';

  @override
  String get proPricingFaqQ1 =>
      'What happens when the shared Free quota window runs out?';

  @override
  String get proPricingFaqA1 =>
      'The shared quota resets automatically on its rolling window shown in the live usage ledger above. For continuous writing sessions, switch to Own Key with zero waiting.';

  @override
  String get proPricingFaqQ2 => 'Can I pay for Pro Managed right now?';

  @override
  String get proPricingFaqA2 =>
      'Not yet. Online payment and subscription billing are not enabled, so this page never charges you. Use the shared Free quota or connect your own model provider in the meantime.';

  @override
  String get proPricingFaqQ3 =>
      'Are my writing drafts private, and can I export my data?';

  @override
  String get proPricingFaqA3 =>
      'Yes. Drafts stay inside your private writing history unless you explicitly post them. You can export your posts and visible bookmark references as JSON or Markdown anytime without paying.';

  @override
  String get proPricingFaqQ4 =>
      'How does Personal Self-Host differ from using this hosted site?';

  @override
  String get proPricingFaqA4 =>
      'Both share the same core features. Using this site requires zero setup; self-hosting via Docker lets you keep the database, uploaded media, and local Ollama models entirely on your own hardware.';

  @override
  String get proPricingBillingViewPlans => 'View plan comparison';

  @override
  String get chatSelectConversation =>
      'Select a conversation to start chatting';

  @override
  String get chatSelectConversationHint =>
      'Pick a direct message or group channel from the list';

  @override
  String get chatDateToday => 'Today';

  @override
  String get chatDateYesterday => 'Yesterday';

  @override
  String get groupJoinedCheck => 'Joined';

  @override
  String get rightRailTrending => 'Trending';

  @override
  String get rightRailWhoToFollow => 'Who to follow';

  @override
  String get rightRailEmptyTrending => 'Sign in to discover trending topics';

  @override
  String get rightRailNoTrending => 'No trending topics yet';

  @override
  String get rightRailEmptyUsers => 'No suggestions right now';

  @override
  String get rightRailFollow => 'Follow';

  @override
  String get rightRailFollowing => 'Following';

  @override
  String rightRailPostsCount({required String count}) {
    return '$count posts';
  }

  @override
  String get authTerms => 'Terms';

  @override
  String get visibilityTitle => 'Blocked and muted accounts';

  @override
  String get visibilityActions => 'Relationship actions';

  @override
  String get visibilityBlocks => 'Blocked';

  @override
  String get visibilityMutes => 'Muted';

  @override
  String get visibilityBlock => 'Block';

  @override
  String get visibilityMute => 'Mute indefinitely';

  @override
  String get visibilityMuteDay => 'Mute for 24 hours';

  @override
  String get visibilityUnblock => 'Unblock';

  @override
  String get visibilityUnmute => 'Unmute';

  @override
  String get visibilityPermanent => 'Muted indefinitely';

  @override
  String visibilityUntil({required String date}) {
    return 'Muted until $date';
  }

  @override
  String get visibilityLoading => 'Loading accounts…';

  @override
  String get visibilityLoadFailed => 'Could not load accounts.';

  @override
  String get visibilityRetry => 'Retry';

  @override
  String get visibilityEmptyBlocks => 'No blocked accounts.';

  @override
  String get visibilityEmptyMutes => 'No muted accounts.';

  @override
  String get visibilityPrevious => 'Previous';

  @override
  String get visibilityNext => 'Next';

  @override
  String visibilityConfirmBlock({required String name}) {
    return 'Blocking $name will remove follows in both directions.';
  }

  @override
  String get visibilitySaved => 'Relationship updated';

  @override
  String get visibilitySessionChanged =>
      'Your account changed. Go back and reopen this page.';

  @override
  String get aiAvailabilityLoading => 'Reading feature status…';

  @override
  String get aiAvailabilityEnabled => 'Generation is enabled.';

  @override
  String get aiAvailabilitySelectExplicitly => 'Explicitly use this skill';

  @override
  String aiAvailabilityModelConfigRevision({required String revision}) {
    return 'Current model configuration revision $revision';
  }

  @override
  String get aiAvailabilityDisabled =>
      'Generation is disabled. You can still view or delete past conversations.';

  @override
  String get aiAvailabilityUnconfigured =>
      'Model configuration is unavailable. You can still view or delete past conversations.';

  @override
  String get aiAvailabilityUnknown =>
      'Feature status is unavailable. Refresh to try again.';

  @override
  String get aiAvailabilityRefresh => 'Refresh feature status';

  @override
  String aiSkillMetadata({
    required String name,
    required String status,
    required String version,
  }) {
    return 'Skill · $name · v$version · $status';
  }

  @override
  String get aiSkillKnowledgeAnswer => 'Knowledge answers';

  @override
  String get aiSkillWritingDraft => 'Writing drafts';

  @override
  String get aiSkillGroupBrief => 'Group briefs';

  @override
  String get aiSkillModerationAdvice => 'Moderation advice';

  @override
  String get aiSkillEnabled => 'Enabled';

  @override
  String get aiSkillDisabled => 'Disabled';

  @override
  String get aiModelVersion => 'Model version';

  @override
  String aiReplyConfigRevision({required String revision}) {
    return 'Generated with configuration $revision';
  }

  @override
  String get aiKnowledgeTitle => 'AI knowledge assistant';

  @override
  String get aiKnowledgeScopeLabel => 'Knowledge scope';

  @override
  String get aiKnowledgeScopePublic => 'Public knowledge';

  @override
  String get aiKnowledgeScopePersonal => 'My bookmarks and posts';

  @override
  String get aiKnowledgeScopeGroup => 'My groups';

  @override
  String get aiKnowledgeScopeChecking => 'Checking knowledge access…';

  @override
  String get aiKnowledgeScopeChooseGroup => 'Select a group';

  @override
  String get aiKnowledgeScopeNoGroups =>
      'You have no groups available for knowledge Q&A.';

  @override
  String get aiKnowledgeAllComments => 'View all comments';

  @override
  String get aiKnowledgeCitedCommentMissing =>
      'The cited comment is unavailable.';

  @override
  String get aiKnowledgeDescription =>
      'Answers questions using sources in the selected scope. Review the cited sources.';

  @override
  String get aiKnowledgeEmpty =>
      'Ask a question about the selected knowledge scope';

  @override
  String get aiKnowledgeHistoryEmpty => 'No knowledge conversations yet';

  @override
  String get aiKnowledgePlaceholder => 'Ask a question about the community';

  @override
  String get aiKnowledgeSearchLabel => 'Search phrase';

  @override
  String get aiKnowledgeSearchPlaceholder => 'Enter text found in your sources';

  @override
  String get aiKnowledgeSearchHint =>
      'Exact text match; edit this phrase to retry.';

  @override
  String get aiKnowledgeSearchInvalid =>
      'Enter a search phrase of at most 256 UTF-8 bytes without control characters.';

  @override
  String get aiKnowledgeInsufficient =>
      'No matching sources were found in this scope. Try different text.';

  @override
  String get aiKnowledgeSources => 'Sources';

  @override
  String get aiKnowledgeRecheckSources => 'Recheck sources';

  @override
  String get aiKnowledgePost => 'Post';

  @override
  String get aiKnowledgeComment => 'Comment';

  @override
  String get aiKnowledgeGroupPost => 'Group post';

  @override
  String get aiKnowledgeGroupComment => 'Group comment';

  @override
  String aiKnowledgeGroupKnowledgeDoc({
    required String id,
    required String revision,
  }) {
    return 'Group document #$id · Revision $revision';
  }

  @override
  String get aiKnowledgeTerms => 'Platform terms';

  @override
  String get aiWritingTitle => 'AI writing assistant';

  @override
  String get aiWritingHistory => 'Conversation history';

  @override
  String get aiWritingConversationTitle => 'Conversation title (optional)';

  @override
  String get aiWritingConversationTitleTooLong =>
      'Shorten the title before saving.';

  @override
  String get aiWritingNew => 'New conversation';

  @override
  String get aiWritingHistoryEmpty => 'No writing conversations yet';

  @override
  String get aiWritingHistoryFailed =>
      'Could not load conversation history. Please retry.';

  @override
  String get aiWritingReplySaved =>
      'The reply was saved. Refresh the conversation to view it.';

  @override
  String get aiWritingMore => 'Load more';

  @override
  String get aiWritingDelete => 'Delete conversation';

  @override
  String get aiWritingDeleteTitle => 'Delete this conversation?';

  @override
  String get aiWritingDeletePrompt =>
      'The conversation and its messages will be deleted and cannot be restored here.';

  @override
  String get aiWritingConversationMissing =>
      'This conversation is unavailable. You can start a new one.';

  @override
  String get aiWritingDeleteUnknown =>
      'Deletion was not confirmed. Refresh the conversation or try again later.';

  @override
  String get aiWritingCancel => 'Cancel';

  @override
  String get aiWritingDescription =>
      'Drafts are for review and are never published automatically.';

  @override
  String get aiWritingEmpty => 'Describe what you want to write';

  @override
  String get aiWritingPlaceholder => 'Describe your writing request';

  @override
  String get aiWritingModeLabel => 'Writing mode';

  @override
  String get aiWritingSourcePlaceholder => 'Paste the source text';

  @override
  String get aiWritingSummarizePost => 'Summarize discussion with AI';

  @override
  String get aiWritingSummaryUnavailable =>
      'Could not read this public discussion. Refresh and try again.';

  @override
  String get aiWritingDiscussionPrefilled =>
      'The public post and some loaded comments are ready to review. You can edit them before sending.';

  @override
  String get aiWritingModeDraft => 'Draft';

  @override
  String get aiWritingModePolish => 'Polish';

  @override
  String get aiWritingModeTags => 'Suggest tags';

  @override
  String get aiWritingModeSummary => 'Summarize discussion';

  @override
  String get aiWritingInstructionPolish =>
      'Polish the following text for clarity while preserving its meaning and facts.';

  @override
  String get aiWritingInstructionTags =>
      'Suggest up to five relevant tags for the following text and briefly explain your choices.';

  @override
  String get aiWritingInstructionSummary =>
      'Summarize the following discussion. List the main viewpoints, confirmed conclusions, and open questions.';

  @override
  String get aiWritingSend => 'Send';

  @override
  String get aiWritingBytes => 'bytes';

  @override
  String get aiWritingRetry => 'Retry response';

  @override
  String get aiWritingReplyCopied => 'Reply copied';

  @override
  String get aiWritingCopyFailed =>
      'Could not copy. Select the text to copy it manually.';

  @override
  String get aiWritingCopyReply => 'Copy reply';

  @override
  String get aiWritingUseAsPost => 'Use as post';

  @override
  String get aiWritingApplyToComposer => 'Use in current post';

  @override
  String get aiProviderTitle => 'Personal AI provider';

  @override
  String get aiProviderScope => 'Used only for your personal AI writing.';

  @override
  String get aiProviderPreset => 'Provider preset';

  @override
  String get aiProviderPresetDefault => 'Default OpenAI endpoint';

  @override
  String get aiProviderPresetProvided => 'Administrator preset';

  @override
  String get aiProviderAddress => 'Service URL';

  @override
  String get aiProviderModel => 'Model ID';

  @override
  String get aiProviderInvalidModel => 'Enter a valid model ID.';

  @override
  String get aiProviderKey => 'API key';

  @override
  String get aiProviderEnterKey => 'Enter the API key for this preset.';

  @override
  String get aiProviderKeepKey => 'Leave blank to keep the saved key.';

  @override
  String get aiProviderInvalidKey =>
      'Use 1–512 printable ASCII characters without spaces.';

  @override
  String get aiProviderEnable => 'Enable for personal AI writing';

  @override
  String get aiProviderUnavailable =>
      'Personal AI setup is unavailable on this server.';

  @override
  String get aiProviderReconnect => 'Enter the API key again to reconnect.';

  @override
  String get aiProviderTest => 'Test saved connection';

  @override
  String get aiProviderRemove => 'Remove connection';

  @override
  String get aiProviderRemoveTitle =>
      'Remove the saved personal AI connection?';

  @override
  String get aiProviderConfirmRemove => 'Confirm removal';

  @override
  String get aiProviderSaved => 'Connection settings saved.';

  @override
  String get aiProviderVerified => 'Connection verified.';

  @override
  String get aiProviderRemoved => 'Connection removed.';

  @override
  String get aiProviderLoadFailed =>
      'Could not read personal AI provider settings.';

  @override
  String get aiProviderSaveFailed =>
      'Could not confirm the save. Refresh settings before trying again.';

  @override
  String get aiProviderTestFailed =>
      'Connection test failed. Check your saved model and API key.';

  @override
  String get aiProviderRemoveFailed =>
      'Could not confirm removal. Refresh settings before trying again.';

  @override
  String get aiWritingComposerSource =>
      'Review the text before sending. Using a reply replaces only the text in your post editor.';

  @override
  String get aiWritingPostTooLong =>
      'Shorten the post to 280 characters or fewer. The reply stays unchanged.';

  @override
  String get aiWritingEditPost => 'Edit and use as post';

  @override
  String get aiWritingShorten => 'Shorten to 280 characters';

  @override
  String get aiWritingShortenPrompt =>
      'Shorten the following reply to a post of at most 280 characters. Preserve facts and qualifications. Return only the post text.';

  @override
  String get aiWritingKeepInput =>
      'Finish the current draft first to avoid overwriting it.';

  @override
  String get aiWritingPostDraft => 'Post draft';

  @override
  String get aiWritingDiscussionChanged =>
      'The public discussion changed or could not be verified. Reopen the original post.';

  @override
  String get aiWritingStop => 'Stop generating';

  @override
  String get aiWritingStopped =>
      'Stopped waiting for the response. Refresh the conversation to check whether it was saved.';

  @override
  String get aiWritingRefresh => 'Refresh conversation';

  @override
  String get aiWritingFailed =>
      'Generation or loading failed. Refresh the conversation and try again.';

  @override
  String get aiWritingAppendUnknown =>
      'The message submission result is unknown. Refresh the conversation before continuing.';

  @override
  String get aiWritingSequenceConflict =>
      'This conversation has changed. Review the latest messages before generating again.';

  @override
  String get aiWritingTooLong =>
      'The message exceeds 65536 bytes. Please shorten it.';

  @override
  String get appTitle => 'NekoTribe';

  @override
  String get windowMinimize => 'Minimize';

  @override
  String get windowMaximize => 'Maximize';

  @override
  String get windowRestore => 'Restore';

  @override
  String get windowClose => 'Close';

  @override
  String get tabHome => 'Home';

  @override
  String get tabDiscover => 'Discover';

  @override
  String get tabNotifications => 'Alerts';

  @override
  String get tabMessages => 'Chat';

  @override
  String get tabProfile => 'Profile';

  @override
  String get authLogin => 'Sign in';

  @override
  String get githubOauthSignIn => 'Sign in with GitHub';

  @override
  String get githubOauthTitle => 'GitHub account';

  @override
  String get githubOauthLink => 'Link GitHub';

  @override
  String get githubOauthUnlink => 'Unlink GitHub';

  @override
  String get githubOauthUnlinkConfirm => 'Unlink this GitHub account?';

  @override
  String get githubOauthUnlinked => 'No linked GitHub account.';

  @override
  String get githubOauthOpen => 'Open GitHub';

  @override
  String get githubOauthOpenHint =>
      'Return to this window after authorizing on GitHub.';

  @override
  String get githubOauthWaiting => 'Waiting for GitHub authorization.';

  @override
  String get githubOauthOpenFailed => 'Could not open GitHub. Try again.';

  @override
  String get githubOauthExpired => 'Authorization expired. Start again.';

  @override
  String get githubOauthAuthorizationFailed =>
      'GitHub authorization ended or the GitHub account is not linked.';

  @override
  String get githubOauthConflict =>
      'Could not change the GitHub link. Check for conflicting links and keep at least one sign-in method.';

  @override
  String get githubOauthUnavailable =>
      'GitHub sign-in is unavailable on this server.';

  @override
  String get passkeysSignIn => 'Sign in with a passkey';

  @override
  String get passkeysTitle => 'Passkeys';

  @override
  String get passkeysAdd => 'Register passkey';

  @override
  String get passkeysRemove => 'Remove passkey';

  @override
  String get passkeysName => 'Name (optional)';

  @override
  String get passkeysNameTooLong => 'Enter a name of up to 80 characters.';

  @override
  String get passkeysEmpty => 'No passkeys registered.';

  @override
  String get passkeysCreated => 'Registered';

  @override
  String get passkeysLastUsed => 'Last used';

  @override
  String get passkeysServerUnavailable =>
      'Passkeys are unavailable on this server.';

  @override
  String get passkeysDeviceUnavailable =>
      'Passkeys are unavailable on this device or browser.';

  @override
  String get passkeysDomainUnavailable =>
      'This device or website is not associated with the passkey domain.';

  @override
  String get passkeysNoAvailableCredentials =>
      'No passkeys are available for this server.';

  @override
  String get authSecureBrowserRequired =>
      'Secure sign-in storage is unavailable. Open the site over HTTPS or use localhost for local development.';

  @override
  String get authRegister => 'Sign up';

  @override
  String get authLogout => 'Sign out';

  @override
  String get authAccount => 'Email / Username';

  @override
  String get authPassword => 'Password';

  @override
  String get authConfirmPassword => 'Confirm password';

  @override
  String get authUsername => 'Username';

  @override
  String get authDisplayName => 'Display name';

  @override
  String get authOtp => 'Code';

  @override
  String get authSendOtp => 'Send code';

  @override
  String authOtpRetrySeconds({required String seconds}) {
    return 'Retry in ${seconds}s';
  }

  @override
  String get authOtpSent => 'OTP sent';

  @override
  String get authPasswordReset => 'Password reset';

  @override
  String get authForgotPassword => 'Forgot?';

  @override
  String get authTwoFactorCode => '2FA code';

  @override
  String get authSubmit => 'Submit';

  @override
  String get authSignInRequired => 'Please sign in to continue.';

  @override
  String get authRememberMe => 'Remember me';

  @override
  String get authInviteCodeOptional => 'Invite code (optional)';

  @override
  String get authOtpRequired => 'Please request a verification code first';

  @override
  String get authPasswordMismatch => 'Passwords do not match';

  @override
  String get authPasswordTooShort =>
      'Password must be at least 6 characters long.';

  @override
  String get authEmailInvalid => 'Enter a valid email address.';

  @override
  String get authNameTooShort =>
      'Username and display name must be at least 2 characters long.';

  @override
  String get authAgreeTerms => 'I have read and agree to the Terms of Service';

  @override
  String get authAgreeTermsRequired => 'Please agree to the Terms of Service';

  @override
  String get authRegistered => 'Registration complete. Please sign in';

  @override
  String get authNoAccount => 'Don\'t have an account?';

  @override
  String get authHaveAccount => 'Already have an account?';

  @override
  String get chatConversation => 'Conversation';

  @override
  String get chatEmptyMessages => 'No messages yet';

  @override
  String get chatSearchMessages => 'Search channel messages';

  @override
  String get chatDmSearchMessages => 'Search direct messages';

  @override
  String get chatSearchSender => 'Sender';

  @override
  String get chatSearchSelf => 'Me';

  @override
  String get chatSearchStartDate => 'Start date';

  @override
  String get chatSearchEndDate => 'End date';

  @override
  String get chatSearchClear => 'Clear filters';

  @override
  String get chatSearchNoSenders => 'No senders available';

  @override
  String get chatSearchDateRange =>
      'Start date must be on or before the end date';

  @override
  String get chatSearchQueryTooLong => 'Use up to 400 bytes for the keyword';

  @override
  String get chatSearchEmpty => 'No matching messages';

  @override
  String get callStart => 'Start a call';

  @override
  String get callVoice => 'Voice call';

  @override
  String get callVideo => 'Video call';

  @override
  String get callIncomingVoice => 'Incoming voice call';

  @override
  String get callIncomingVideo => 'Incoming video call';

  @override
  String get callSelectMember => 'Choose whom to call';

  @override
  String get callNoMembers => 'No other members available';

  @override
  String get callAccept => 'Accept';

  @override
  String get callReject => 'Decline';

  @override
  String get callHangup => 'Hang up';

  @override
  String get callPreparing => 'Preparing microphone or camera';

  @override
  String get callRinging => 'Waiting for an answer…';

  @override
  String get callConnecting => 'Connecting…';

  @override
  String get callRejected => 'Call declined';

  @override
  String get callTimeout => 'Call timed out';

  @override
  String get callBusy => 'A participant is already in a call';

  @override
  String get callUnavailable => 'Calling service is unavailable';

  @override
  String get callDisconnected => 'Connection lost. Call ended.';

  @override
  String get callEnded => 'Call ended';

  @override
  String get callAnsweredElsewhere => 'Answered on another device';

  @override
  String get callUnsupported => 'Calls are unavailable on this platform';

  @override
  String get callInsecure =>
      'Your browser requires a secure context for microphone and camera access';

  @override
  String get callPermission => 'Microphone or camera permission was denied';

  @override
  String get callDeviceUnavailable =>
      'Unable to access the microphone or camera';

  @override
  String get callFailed => 'Unable to connect the call';

  @override
  String get chatDmEmpty => 'No direct messages yet. Say hello!';

  @override
  String get chatDmRead => 'Read';

  @override
  String get chatDmTyping => 'Typing…';

  @override
  String get chatChannelTyping => 'Someone is typing…';

  @override
  String get chatDmContentSize =>
      'Direct message text can be up to 4,000 bytes.';

  @override
  String get chatDmCancelReply => 'Cancel reply';

  @override
  String get chatDmReact => 'Add emoji reaction';

  @override
  String get chatDmSend => 'Send direct message';

  @override
  String get chatSend => 'Send message';

  @override
  String get chatDmLoadOlder => 'Load older messages';

  @override
  String get chatMessageHint => 'Type a message...';

  @override
  String get chatPin => 'Pin';

  @override
  String get chatUnpin => 'Unpin';

  @override
  String get chatReply => 'Reply';

  @override
  String get chatReplyingTo => 'Replying to';

  @override
  String get chatCancelReply => 'Cancel reply';

  @override
  String get chatEditMessage => 'Edit message';

  @override
  String get chatDeleteMessage => 'Delete message';

  @override
  String get chatDeleteMessageBody =>
      'This message will be removed from the channel.';

  @override
  String get chatDeleteDirectMessageBody =>
      'Delete this message from the conversation for both participants?';

  @override
  String get chatMessageUpdated => 'Message updated';

  @override
  String get chatMessageDeleted => 'Message deleted';

  @override
  String get chatDeletedMessage => 'Message deleted';

  @override
  String get chatEdited => 'edited';

  @override
  String get chatUploadAttachment => 'Upload attachment';

  @override
  String get chatAttachmentCount =>
      'Each message can have up to 32 attachments.';

  @override
  String get chatAttachmentEmpty => 'Choose a non-empty attachment.';

  @override
  String get chatAttachmentReselect =>
      'Upload failed. Select this attachment again.';

  @override
  String get feedEmpty => 'No posts yet';

  @override
  String get feedLoading => 'Loading...';

  @override
  String get feedRefresh => 'Pull to refresh';

  @override
  String get feedBackToTop => 'Back to top · Refresh';

  @override
  String get motionReadingProgress => 'Reading progress';

  @override
  String get composePlaceholder => 'Share something...';

  @override
  String get composePublish => 'Publish';

  @override
  String get composeMedia => 'Add image';

  @override
  String get composeVideo => 'Add video';

  @override
  String get composeMediaLimit => 'You can add up to 4 attachments per post.';

  @override
  String get composeMediaSize => 'Each attachment must be 500 MiB or smaller.';

  @override
  String get composePublishUnconfirmed =>
      'Could not confirm publication. Your draft is still open. Check whether it was published before trying again.';

  @override
  String get composeMediaRetry =>
      'The upload session expired. Select the remaining attachments again.';

  @override
  String get mediaCopyVideoLink => 'Copy video link';

  @override
  String get mediaOpenVideoInBrowser => 'Play in browser';

  @override
  String get mediaVideoOpenFailed =>
      'Could not open the browser. Copy the video link instead.';

  @override
  String get mediaOpenVideo => 'Show video player';

  @override
  String get mediaCloseVideo => 'Hide video player';

  @override
  String get mediaVideoLinkCopied => 'Video link copied.';

  @override
  String get composeMediaVisibilityLocked =>
      'Remove the attachments to change whether the post is public.';

  @override
  String get composeMediaInUse => 'This attachment is still in use.';

  @override
  String get composeImageDescription => 'Generate image description and topics';

  @override
  String get composeImageSuggestions => 'Image description and topics';

  @override
  String get composeImageAltText => 'Image alt text';

  @override
  String get composeImageAltInvalid => 'Use one line of text, up to 500 bytes.';

  @override
  String get composeImageTopics => 'Suggested topics';

  @override
  String composeImageTopicsLimit({required String count}) {
    return 'The draft has room for $count more topics.';
  }

  @override
  String get composeImageApply => 'Apply to draft';

  @override
  String get composeLocation => 'Location';

  @override
  String get composeLocationHint => 'Add a place';

  @override
  String get composeTags => 'Tags';

  @override
  String get composeTagsHint =>
      'Separate with commas; #tags in the text are included';

  @override
  String get commonCancel => 'Cancel';

  @override
  String get commonClose => 'Close';

  @override
  String get commonConfirm => 'Confirm';

  @override
  String get commonSave => 'Save';

  @override
  String get commonEdit => 'Edit';

  @override
  String get commonDelete => 'Delete';

  @override
  String get commonShare => 'Share';

  @override
  String get commonLike => 'Like';

  @override
  String get commonUnlike => 'Unlike';

  @override
  String get postCommentReply => 'Reply to comment';

  @override
  String get postCommentReplySent => 'Reply sent';

  @override
  String get postCommentDeleteTitle => 'Delete this comment?';

  @override
  String get postCommentDeleteBody =>
      'This cannot be undone. Other people’s replies will remain.';

  @override
  String get commonComment => 'Comment';

  @override
  String get commonBookmark => 'Bookmark';

  @override
  String get commonUnbookmark => 'Remove bookmark';

  @override
  String get commonReport => 'Report';

  @override
  String get commonMore => 'More';

  @override
  String get commonFollow => 'Follow';

  @override
  String get commonUnfollow => 'Unfollow';

  @override
  String get commonSearch => 'Search';

  @override
  String get commonSettings => 'Settings';

  @override
  String get commonTheme => 'Theme';

  @override
  String get commonLanguage => 'Language';

  @override
  String get commonLoading => 'Loading';

  @override
  String get commonError => 'Error';

  @override
  String get commonRetry => 'Retry';

  @override
  String get commonNetworkError => 'Network error';

  @override
  String get commonCopy => 'Copy';

  @override
  String get commonDone => 'Done';

  @override
  String get commonBack => 'Back';

  @override
  String get errorConnection =>
      'Cannot connect to the service. Start the backend entry and try again.';

  @override
  String get errorUnauthorized => 'Session expired. Please sign in again.';

  @override
  String get errorForbidden => 'You do not have permission to do this.';

  @override
  String get errorNotFound => 'This content does not exist or was removed.';

  @override
  String get errorValidation => 'Please check your input and try again.';

  @override
  String get errorGeneric => 'Something went wrong. Please try again later.';

  @override
  String get errorTimeout =>
      'Request timed out. Check your network and try again.';

  @override
  String get commonSuccess => 'Success';

  @override
  String get commonCreate => 'Create';

  @override
  String get commonPost => 'Post';

  @override
  String get commonDetails => 'Details';

  @override
  String get commonAll => 'All';

  @override
  String get commonUnread => 'Unread';

  @override
  String get commonCurrent => 'Current';

  @override
  String get commonPublic => 'Public';

  @override
  String get commonFollowersOnly => 'Followers';

  @override
  String get commonMentionedOnly => 'Mentioned';

  @override
  String get commonPrivate => 'Private';

  @override
  String get commonReason => 'Reason';

  @override
  String get commonSubmit => 'Submit';

  @override
  String get commonRestore => 'Restore';

  @override
  String get commonMarkRead => 'Mark read';

  @override
  String get commonMarkUnread => 'Mark unread';

  @override
  String get commonPrevious => 'Previous';

  @override
  String get commonNext => 'Next';

  @override
  String get mediaOpen => 'Open media';

  @override
  String get mediaDownload => 'Download attachment';

  @override
  String get mediaCancelDownload => 'Cancel download';

  @override
  String get mediaDownloadFailed => 'Could not download attachment.';

  @override
  String get mediaLightboxTitle => 'Media preview';

  @override
  String get themeMode => 'Color mode';

  @override
  String get themeColor => 'Theme color';

  @override
  String get themeColorPink => 'Pink';

  @override
  String get themeGlass => 'Liquid glass';

  @override
  String get themeGlassStandard => 'Lively & clear';

  @override
  String get themeGlassSubtle => 'Soft & subtle';

  @override
  String get themeColorBlue => 'Blue';

  @override
  String get themeColorGreen => 'Green';

  @override
  String get themeColorAmber => 'Amber';

  @override
  String get themeColorViolet => 'Violet';

  @override
  String get themeColorTeal => 'Teal';

  @override
  String get settingsOptionSystem => 'System';

  @override
  String get settingsOptionLight => 'Light';

  @override
  String get settingsOptionDark => 'Dark';

  @override
  String get settingsOptionZh => 'Chinese';

  @override
  String get settingsOptionEn => 'English';

  @override
  String get settingsSectionAppearance => 'Appearance';

  @override
  String get settingsSectionAccount => 'Account surfaces';

  @override
  String get settingsSectionPrivacy => 'Account & Privacy';

  @override
  String get settingsSectionNotifications => 'Notifications';

  @override
  String get settingsSectionSentiment => 'SentimentFlow';

  @override
  String get settingsSectionSecurity => 'Security';

  @override
  String get settingsSectionEndpoint => 'Server endpoint';

  @override
  String get settingsAppearanceTitle => 'Appearance';

  @override
  String get settingsAppearanceWorkspace => 'Appearance workspace';

  @override
  String get settingsAppearanceCompact => 'Compact mode';

  @override
  String get settingsAppearanceCompactHint =>
      'Use tighter spacing for interface controls.';

  @override
  String get settingsAppearanceFontSize => 'Text size';

  @override
  String get settingsAppearanceFontSizeHint =>
      'Adjust reading scale across timelines and pages.';

  @override
  String get settingsAppearanceFontSizeSmall => 'Compact';

  @override
  String get settingsAppearanceFontSizeNormal => 'Default';

  @override
  String get settingsAppearanceFontSizeLarge => 'Large';

  @override
  String get settingsAppearanceHighContrast => 'High contrast';

  @override
  String get settingsAccountProfile => 'Profile';

  @override
  String get settingsAccountEditProfile => 'Edit profile';

  @override
  String get settingsAccountGroups => 'Groups';

  @override
  String get settingsAccountMyPosts => 'My posts';

  @override
  String get settingsAccountPersonalAnalysis => 'Personal analysis';

  @override
  String get settingsAccountDataAnalysis => 'Data analysis';

  @override
  String get settingsSectionContent => 'Content';

  @override
  String get settingsSectionTools => 'Tools & settings';

  @override
  String get settingsSectionAi => 'AI assistants';

  @override
  String get settingsAccountLikedPosts => 'Liked posts';

  @override
  String get settingsAccountBookmarks => 'Bookmarks';

  @override
  String get settingsAccountPro => 'NekoTribe Pro';

  @override
  String get accountResourcesTitle => 'Resources and data';

  @override
  String get accountResourcesAiTitle => 'AI usage';

  @override
  String get accountResourcesQuota => 'AI quota';

  @override
  String accountResourcesQuotaValue({
    required String limit,
    required String seconds,
    required String used,
  }) {
    return '$used / $limit units per $seconds s';
  }

  @override
  String get accountResourcesUnavailable => 'Temporarily unavailable';

  @override
  String get accountResourcesMedia => 'Uploaded media';

  @override
  String accountResourcesMediaValue({
    required String bytes,
    required String files,
  }) {
    return '$files files · $bytes bytes';
  }

  @override
  String get accountResourcesHistory => 'AI conversations';

  @override
  String get accountResourcesExport => 'Export personal data';

  @override
  String get accountResourcesExportDescription =>
      'Download your posts and visible bookmark references.';

  @override
  String get accountResourcesExportFailed => 'Could not download the export.';

  @override
  String get settingsAccountBilling => 'Billing';

  @override
  String get profileSaved => 'Profile saved';

  @override
  String get profileDisplayName => 'Display name';

  @override
  String get profileBio => 'Bio';

  @override
  String get profileLocation => 'Location';

  @override
  String get profileWebsite => 'Website';

  @override
  String get profilePhone => 'Phone';

  @override
  String get profileBirthDate => 'Birth date';

  @override
  String get profileBirthDateInvalid =>
      'Enter a valid date in YYYY-MM-DD format.';

  @override
  String get profileSessionChanged =>
      'Your session changed. Reopen the profile editor.';

  @override
  String get profileChangeAvatar => 'Change avatar';

  @override
  String get profileAvatarUpdated => 'Avatar updated';

  @override
  String get settingsPrivacyLoginAlerts => 'Login alerts';

  @override
  String get settingsPrivacyShowOnlineStatus => 'Show online status';

  @override
  String get settingsPrivacyAllowDmStrangers => 'Allow DMs from strangers';

  @override
  String get settingsPrivacyProfileVisibility => 'Profile visibility';

  @override
  String get settingsNotificationsPush => 'Push notifications';

  @override
  String get settingsNotificationsEmail => 'Email notifications';

  @override
  String get settingsSentimentEnable => 'Enable AI sentiment';

  @override
  String get settingsSentimentProbabilities => 'Return probabilities';

  @override
  String get settingsSentimentMetadata => 'Include metadata';

  @override
  String get settingsSentimentModel => 'Default model';

  @override
  String get settingsSentimentTopK => 'Top-K results';

  @override
  String get settingsSentimentRuntimeReady => 'SentimentFlow connected';

  @override
  String get settingsSecuritySecurity => 'Security';

  @override
  String get settingsSecuritySessions => 'Sessions';

  @override
  String get settingsSecurityStatements => 'Account statements';

  @override
  String get feedTabRecommended => 'Recommended';

  @override
  String get feedTabFollowing => 'Following';

  @override
  String get feedTabTrending => 'Trending';

  @override
  String get feedTabGroups => 'Group activity';

  @override
  String get feedRecommendedExplanation =>
      'Recommendations use who you follow, tags from posts you liked or saved in the past 30 days, recency, and your feedback.';

  @override
  String get feedRecommendedInfoTitle => 'About recommendations';

  @override
  String get postShowMore => 'Show more';

  @override
  String get postShowLess => 'Show less';

  @override
  String get commonLinkCopied => 'Link copied';

  @override
  String get feedGroupsAuthRequired =>
      'Sign in to see activity from your groups.';

  @override
  String get feedLoadMore => 'Load more';

  @override
  String get feedFollowingAuthRequired =>
      'Sign in to see posts from people you follow.';

  @override
  String get postTitle => 'Post';

  @override
  String get tagAnalyticsTitle => 'Topic statistics';

  @override
  String get tagAnalyticsPosts => 'Posts';

  @override
  String get tagAnalyticsAuthors => 'Authors';

  @override
  String get tagAnalyticsViews => 'Views';

  @override
  String get tagAnalyticsLikes => 'Likes';

  @override
  String get tagAnalyticsEngagement => 'Average engagement';

  @override
  String get tagAnalyticsRetry => 'Retry loading topic statistics';

  @override
  String get postEditTitle => 'Edit post';

  @override
  String get postEditUnconfirmed =>
      'Could not confirm the edit was saved. Your edits are still open. Check the post before trying again.';

  @override
  String get postEditLanguageJa => 'Japanese';

  @override
  String get postEditLanguageKo => 'Korean';

  @override
  String get postEditSessionChanged =>
      'Your session changed. Reopen the editor from the post.';

  @override
  String get postEditKeepAttachments => 'Attachments to keep';

  @override
  String get postEditAttachment => 'Attachment';

  @override
  String get postPublishWithAttachmentRemoval =>
      'Remove private attachments and make public?';

  @override
  String get postPublishAttachmentRemovalNotice =>
      'Only public attachments will remain on this post.';

  @override
  String get postContent => 'Content';

  @override
  String get postVisibility => 'Visibility';

  @override
  String get postDeleteTitle => 'Delete post';

  @override
  String get postDeleteBody => 'This post will be removed from NekoTribe.';

  @override
  String get postDeleted => 'Post deleted';

  @override
  String get postQuoteTitle => 'Quote post';

  @override
  String get postQuoteHint => 'Add your comment';

  @override
  String get postQuoteMenu => 'Quote';

  @override
  String get postQuotePosted => 'Quote posted';

  @override
  String get postQuoteUnconfirmed =>
      'Could not confirm the repost. Refresh to check before trying again.';

  @override
  String get postFeedbackSaved =>
      'Feedback saved. It will apply when you refresh your feed.';

  @override
  String get postFeedbackNotInterested => 'Not interested';

  @override
  String get postFeedbackShowLess => 'See less from this author';

  @override
  String get tweetTimelineHome => 'Home';

  @override
  String get tweetTimelineMentions => 'Mentions';

  @override
  String get tweetTimelineBookmarks => 'Bookmarks';

  @override
  String get tweetTimelineLikes => 'Likes';

  @override
  String get accountLikesSort => 'Sort liked posts';

  @override
  String get accountLikesSortNewest => 'Recently liked';

  @override
  String get accountLikesSortOldest => 'Earliest liked';

  @override
  String get accountLikesSortPopular => 'Popular posts';

  @override
  String get accountPostsSearch => 'Search my posts';

  @override
  String get accountPostsClearSearch => 'Clear search';

  @override
  String get accountPostsMore => 'Load more posts';

  @override
  String get accountPostsPublish => 'Publish a post';

  @override
  String get accountPostsPostStats => 'Post analytics';

  @override
  String get accountPostsVisibilityFilter =>
      'Filter loaded posts by visibility';

  @override
  String get accountPostsVisibilityAll => 'All visibility levels';

  @override
  String get accountPostsVisibilityEmpty => 'No matching posts loaded';

  @override
  String get accountPostsSort => 'Sort my posts';

  @override
  String get accountPostsSortNewest => 'Newest posts';

  @override
  String get accountPostsSortOldest => 'Oldest posts';

  @override
  String get accountPostsSortPopular => 'Popular posts';

  @override
  String get tweetTimelineTrending => 'Trending';

  @override
  String get tweetTimelineUser => 'User posts';

  @override
  String get tweetTimelineMine => 'My posts';

  @override
  String get reportSubmitted => 'Report submitted';

  @override
  String get reportReasonSpam => 'Spam';

  @override
  String get reportReasonAbuse => 'Abuse / Harassment';

  @override
  String get reportReasonHate => 'Hate speech';

  @override
  String get reportReasonSexual => 'Sexual content';

  @override
  String get reportReasonViolence => 'Violence';

  @override
  String get reportReasonMisinformation => 'Misinformation';

  @override
  String get reportReasonCopyright => 'Copyright';

  @override
  String get reportReasonOther => 'Other';

  @override
  String get reportDetails => 'Details';

  @override
  String get profileFollowers => 'Followers';

  @override
  String profileMutualFollowing({required String count}) {
    return '$count mutual following';
  }

  @override
  String get profileFollowing => 'Following';

  @override
  String get profilePosts => 'Posts';

  @override
  String get profileLikes => 'Likes';

  @override
  String get profileMessage => 'Message';

  @override
  String get profileTabPosts => 'Posts';

  @override
  String get profileTabReplies => 'Replies';

  @override
  String get profileTabMedia => 'Media';

  @override
  String get profileEditProfile => 'Edit profile';

  @override
  String get profileOnline => 'Online';

  @override
  String get profileOffline => 'Offline';

  @override
  String profilePostsSubtitle({required String count}) {
    return '$count posts';
  }

  @override
  String get postStatsReposts => 'Reposts';

  @override
  String get postStatsLikes => 'Likes';

  @override
  String get postStatsComments => 'Comments';

  @override
  String get postStatsViews => 'Views';

  @override
  String get postReplyPlaceholder => 'Post your reply';

  @override
  String get notificationEmpty => 'No notifications';

  @override
  String get notificationDirectUnavailable =>
      'This conversation is no longer accessible.';

  @override
  String get notificationInbox => 'Back to notifications';

  @override
  String get notificationTrash => 'Deleted notifications';

  @override
  String get notificationTrashEmpty => 'No deleted notifications';

  @override
  String get notificationRealtimeUnavailable =>
      'Live notifications are temporarily unavailable.';

  @override
  String get notificationRealtimeConnecting =>
      'Connecting to live notifications…';

  @override
  String get notificationFilter => 'Filter';

  @override
  String get notificationFilterAllTypes => 'All types';

  @override
  String get notificationFilterFollows => 'Follows';

  @override
  String get notificationFilterLikes => 'Likes';

  @override
  String get notificationFilterComments => 'Comments';

  @override
  String get notificationFilterMentions => 'Mentions';

  @override
  String get notificationFilterGroups => 'Groups';

  @override
  String get notificationFilterSystem => 'System';

  @override
  String get notificationTabAll => 'All';

  @override
  String get notificationTabUnread => 'Unread';

  @override
  String get unreadSummary => 'Unread summary';

  @override
  String get unreadChannels => 'Group channels';

  @override
  String get unreadInvites => 'Pending group invitations';

  @override
  String get unreadModeration => 'Pending moderation cases';

  @override
  String get unreadStale => 'Unread summary could not be updated';

  @override
  String get notificationTabMentions => 'Mentions';

  @override
  String get notificationTabSystem => 'System';

  @override
  String get notificationDeviceDetails => 'Device details';

  @override
  String get notificationMarkAllRead => 'Mark all read';

  @override
  String get notificationMarkListedRead => 'Mark listed notifications as read';

  @override
  String get notificationDeleted => 'Deleted';

  @override
  String get chatEmpty => 'No conversations';

  @override
  String get chatDirect => 'Direct';

  @override
  String get chatGroups => 'Groups';

  @override
  String get chatNoGroups => 'No chat groups';

  @override
  String get chatNoChannels => 'No channels in this group';

  @override
  String get chatMoreGroups => 'Load more groups';

  @override
  String get chatConversationsPreviousPage => 'Previous page';

  @override
  String get chatConversationsNextPage => 'Next page';

  @override
  String get chatChannelContextChanged =>
      'Your session changed. Reopen the channel list.';

  @override
  String get chatChooseChannel => 'Choose channel';

  @override
  String get chatCreateChannel => 'Create channel';

  @override
  String get chatChannelName => 'Channel name';

  @override
  String get chatChannelCategory => 'Channel category';

  @override
  String get chatChannelNameLimit =>
      'Channel names allow up to 100 UTF-8 bytes.';

  @override
  String get chatChannelCategoryLimit =>
      'Categories allow up to 50 UTF-8 bytes.';

  @override
  String get chatPrivateChannel => 'Private channel';

  @override
  String get chatMuted => 'Muted';

  @override
  String get chatMuteChannel => 'Mute channel';

  @override
  String get chatUnmuteChannel => 'Unmute channel';

  @override
  String get chatEditChannel => 'Edit channel';

  @override
  String get chatDeleteChannel => 'Delete channel';

  @override
  String get chatDeleteChannelBody =>
      'This channel and its messages will be deleted.';

  @override
  String chatMembersChannels({
    required String channels,
    required String members,
  }) {
    return '$members members · $channels channels';
  }

  @override
  String get chatMembersRefresh => 'Refresh members';

  @override
  String get chatMembersEmpty => 'No chat members';

  @override
  String get chatMemberOwner => 'Owner';

  @override
  String get chatMemberAdmin => 'Admin';

  @override
  String get chatMemberModerator => 'Moderator';

  @override
  String get chatMemberSilenced => 'Muted';

  @override
  String get chatMemberOnline => 'Online';

  @override
  String get chatMemberOffline => 'Offline';

  @override
  String get groupTitle => 'Groups';

  @override
  String get groupDiscover => 'Discover';

  @override
  String get groupPopular => 'Popular';

  @override
  String get groupSharePost => 'Copy group post link';

  @override
  String get groupSummaryUnavailable =>
      'Could not read this public discussion. Refresh and try again.';

  @override
  String get groupCommentOrderLabel => 'Sort comments';

  @override
  String get groupCommentOrderNewest => 'Newest';

  @override
  String get groupCommentOrderOldest => 'Oldest';

  @override
  String get groupCommentOrderPopular => 'Popular';

  @override
  String get groupCommentTooLong =>
      'Shorten the comment to at most 1,000 bytes.';

  @override
  String get groupCommentUnconfirmed =>
      'Could not confirm the comment. Refresh the comments before retrying.';

  @override
  String get groupShareCopied => 'Group post link copied';

  @override
  String get groupShareUnavailable =>
      'This client has no shareable website address configured.';

  @override
  String get groupFilterTitle => 'Filter groups';

  @override
  String get groupFilterActive => 'Group filters active';

  @override
  String get groupFilterSearch => 'Group name or description';

  @override
  String get groupFilterAll => 'Any';

  @override
  String get groupFilterClear => 'Clear filters';

  @override
  String get groupFilterApply => 'Apply filters';

  @override
  String get groupFilterEmpty => 'No groups match';

  @override
  String get groupMy => 'My Groups';

  @override
  String get groupInvites => 'Invites';

  @override
  String get groupInvitePreview => 'Preview group invitation';

  @override
  String get groupInviteInput => 'Enter an invite code or link';

  @override
  String get groupInviteInvalid => 'This invite code or link is invalid.';

  @override
  String get groupInvitePending => 'Your request is awaiting approval.';

  @override
  String get groupInviteUnavailable => 'You can’t join this group.';

  @override
  String get groupInviteJoined => 'You’re a member of this group.';

  @override
  String get groupInviteOpenGroup => 'Open group';

  @override
  String get groupCreateTitle => 'Create group';

  @override
  String get groupName => 'Name';

  @override
  String get groupSlug => 'Slug';

  @override
  String get groupDescription => 'Description';

  @override
  String get groupAvatar => 'Group avatar';

  @override
  String get groupAvatarHint => 'Used in lists, chats, and invitations';

  @override
  String get groupCover => 'Group cover';

  @override
  String get groupCoverHint => 'Upload a wide image for the group page cover';

  @override
  String get groupUploadAvatar => 'Upload group avatar';

  @override
  String get groupUploadCover => 'Upload group cover';

  @override
  String get groupPrivacy => 'Privacy';

  @override
  String get groupPrivacyPublic => 'Public';

  @override
  String get groupPrivacyPrivate => 'Private';

  @override
  String get groupPrivacySecret => 'Secret';

  @override
  String get groupCategory => 'Category';

  @override
  String get groupCategoryTech => 'Tech';

  @override
  String get groupCategoryGame => 'Games';

  @override
  String get groupCategoryMusic => 'Music';

  @override
  String get groupCategoryArt => 'Art';

  @override
  String get groupCategoryLife => 'Life';

  @override
  String get groupCategoryStudy => 'Study';

  @override
  String get groupCategoryWork => 'Work';

  @override
  String get groupCategoryOther => 'Other';

  @override
  String get groupTags => 'Tags';

  @override
  String get groupTagsHint => 'Separate with commas or spaces, up to 8';

  @override
  String get groupJoinApproval => 'Require join approval';

  @override
  String get groupJoinApprovalHint =>
      'When enabled, admins approve new members before they join';

  @override
  String get groupPostPermission => 'Post permission';

  @override
  String get groupPostPermissionAll => 'All members';

  @override
  String get groupPostPermissionModeratorUp => 'Admins and moderators';

  @override
  String get groupPostPermissionAdminOnly => 'Admins only';

  @override
  String get groupInviteMaxUses => 'Invite uses';

  @override
  String get groupInviteExpireHours => 'Valid hours';

  @override
  String get groupDangerTitle => 'Danger zone';

  @override
  String get groupDeleteConfirm => 'Type group name to confirm deletion';

  @override
  String get groupDelete => 'Delete group';

  @override
  String get groupEmpty => 'No groups';

  @override
  String get groupEmptyMy => 'You haven\'t joined any groups yet';

  @override
  String get groupInvitesEmpty => 'No invites';

  @override
  String get groupInvitesViewAll => 'View all invitations';

  @override
  String get groupInvitesTargetUnavailable =>
      'This invitation is no longer available.';

  @override
  String get groupInviteResponseAccept => 'Accept invitation';

  @override
  String get groupInviteResponseReject => 'Decline invitation';

  @override
  String get groupInviteResponseAccepted => 'Invitation accepted';

  @override
  String get groupInviteResponseRejected => 'Invitation declined';

  @override
  String get groupInviteResponseUnknown =>
      'The response could not be confirmed. Reloading your invitations.';

  @override
  String get postCommentsEmpty => 'No comments yet';

  @override
  String get postRepliesTitle => 'Post replies';

  @override
  String get postRepliesEmpty => 'No reply posts yet';

  @override
  String get postRepliesWrite => 'Write a reply post';

  @override
  String get postRepliesMore => 'Load more replies';

  @override
  String get postRepostsTitle => 'Reposts';

  @override
  String get postRepostsEmpty => 'No reposts yet';

  @override
  String get postRepostsMore => 'Load more reposts';

  @override
  String get postLikersTitle => 'View likes';

  @override
  String get postLikersEmpty => 'No visible likes on this page';

  @override
  String get postLikersFailed => 'Could not load likes';

  @override
  String get postLikersExpired =>
      'Your session changed. Reopen the list from the post.';

  @override
  String get postLikersRetry => 'Retry';

  @override
  String get postLikersPrevious => 'Previous page';

  @override
  String get postLikersNext => 'Next page';

  @override
  String get groupGroup => 'Group';

  @override
  String get groupInviteFrom => 'From';

  @override
  String get groupMembers => 'members';

  @override
  String get groupJoin => 'Join';

  @override
  String get groupCancelRequest => 'Cancel pending request';

  @override
  String get groupMembershipOwner => 'You own this group';

  @override
  String get groupMembershipUnavailable => 'Joining is unavailable';

  @override
  String get groupMemberPostsOnly =>
      'Only active members can view posts in this group';

  @override
  String get groupLeave => 'Leave';

  @override
  String get moderationAdviceTitle => 'AI review assistant';

  @override
  String get moderationAdviceDescription =>
      'Uses the target’s public text and published rules. Review the recommendation before deciding what action to take.';

  @override
  String get moderationAdviceGenerate => 'Generate advice';

  @override
  String get moderationAdviceRefresh => 'Refresh history';

  @override
  String get moderationAdviceGenerating => 'Generating advice…';

  @override
  String get moderationAdviceStopGeneration => 'Stop generating';

  @override
  String get moderationAdviceGenerationSaved =>
      'The advice was saved. Refresh history to view it.';

  @override
  String get moderationAdviceGenerationStopped =>
      'Stopped waiting for advice. Refresh history to check whether it was saved.';

  @override
  String get moderationAdviceLoading => 'Loading history…';

  @override
  String get moderationAdviceEmpty => 'No saved advice for this target.';

  @override
  String get moderationAdviceAnalysisTextOnly => 'Text-only analysis';

  @override
  String get moderationAdviceAnalysisTextAndImages => 'Text and image analysis';

  @override
  String get moderationAdviceExpired =>
      'This advice is no longer available because its evidence or rules changed.';

  @override
  String get moderationAdviceInsufficient =>
      'There is not enough eligible public text to generate advice. Review the target manually.';

  @override
  String get moderationAdviceUnavailable =>
      'The review assistant is temporarily unavailable.';

  @override
  String get moderationAdviceConflict =>
      'The target, rules, or history changed. Refresh history before trying again.';

  @override
  String get moderationAdviceFailed =>
      'Could not load or generate advice. Refresh history before trying again.';

  @override
  String get moderationAdviceForbidden =>
      'You don’t have access to this advice.';

  @override
  String get moderationAdviceSessionChanged =>
      'Your session changed. Reopen the review queue.';

  @override
  String moderationAdviceRule({required String id, required String version}) {
    return 'Rule #$id · version $version';
  }

  @override
  String get moderationAdviceOpenSource => 'Open reviewed content';

  @override
  String get moderationAdviceFeedbackLabel => 'Rate this review advice';

  @override
  String get moderationAdviceFeedbackSaving => 'Saving rating…';

  @override
  String get moderationAdviceDeleteConversation =>
      'Delete current AI conversation';

  @override
  String get moderationAdviceDeleteHistoricalConversation =>
      'Delete this advice’s conversation';

  @override
  String get moderationAdviceDeleteHistoricalPrompt =>
      'Delete all advice and ratings in the selected conversation?';

  @override
  String get moderationAdviceDeletePrompt =>
      'Delete the advice and ratings in this AI conversation? Other conversations and the moderation case will be kept.';

  @override
  String get moderationAdviceConfirmDelete => 'Confirm conversation deletion';

  @override
  String get moderationAdviceDeleting => 'Deleting AI conversation…';

  @override
  String get moderationAdviceDeleted => 'AI conversation deleted.';

  @override
  String get moderationAdviceDeleteUnknown =>
      'Could not confirm deletion. Refresh history to check.';

  @override
  String get moderationAdviceFeedbackSaved => 'Rating saved.';

  @override
  String get moderationAdviceFeedbackUnavailable =>
      'Ratings are temporarily unavailable. Refresh history to view the advice.';

  @override
  String get moderationAdviceFeedbackFailed =>
      'Could not confirm the rating. Refresh history before trying again.';

  @override
  String get moderationAdviceFeedbackHelpful => 'Helpful';

  @override
  String get moderationAdviceFeedbackIncorrect => 'Incorrect';

  @override
  String get moderationAdviceFeedbackInsufficient => 'Insufficient evidence';

  @override
  String get moderationAdviceLoadingRule => 'Loading rule…';

  @override
  String get moderationAdviceRuleUnavailable =>
      'This rule version is unavailable in this app build.';

  @override
  String get moderationAdviceRiskNone => 'No risk identified';

  @override
  String get moderationAdviceRiskSpam => 'Spam';

  @override
  String get moderationAdviceRiskHarassment => 'Harassment';

  @override
  String get moderationAdviceRiskHate => 'Hate';

  @override
  String get moderationAdviceRiskViolence => 'Violence';

  @override
  String get moderationAdviceRiskAdult => 'Adult content';

  @override
  String get moderationAdviceRiskMisinformation => 'Misinformation';

  @override
  String get moderationAdviceRiskCopyright => 'Copyright';

  @override
  String get moderationAdviceRiskOther => 'Other risk';

  @override
  String get moderationAdviceRecommendationNoAction => 'No action suggested';

  @override
  String get moderationAdviceRecommendationHumanReview =>
      'Manual review suggested';

  @override
  String get moderationAdviceRecommendationConsiderRemoval =>
      'Consider removal';

  @override
  String get aiGroupDraftTitle => 'Group drafts';

  @override
  String get aiGroupDraftHistory => 'Conversation history';

  @override
  String get aiGroupDraftNew => 'New conversation';

  @override
  String get aiGroupDraftDelete => 'Delete conversation';

  @override
  String get aiGroupDraftDeleteQuestion =>
      'Delete this conversation and its drafts?';

  @override
  String get aiGroupDraftConfirmDelete => 'Confirm delete';

  @override
  String get aiGroupDraftDeleted => 'Conversation deleted.';

  @override
  String get aiGroupDraftDeleteFailed =>
      'Could not confirm deletion. Refresh history.';

  @override
  String get aiGroupDraftUntitled => 'Group conversation';

  @override
  String get aiGroupDraftNoHistory =>
      'No draft conversations for this group yet.';

  @override
  String get aiGroupDraftMore => 'Load more';

  @override
  String get aiGroupDraftKind => 'Draft type';

  @override
  String get aiGroupDraftSearchTerm => 'Search phrase (optional)';

  @override
  String get aiGroupDraftSearchInvalid =>
      'Use at most 256 UTF-8 bytes and omit control characters.';

  @override
  String get aiGroupDraftWeeklyReport => 'Weekly report';

  @override
  String get aiGroupDraftSkill => 'Skill';

  @override
  String get aiGroupDraftAutomaticSkill => 'Automatic skill';

  @override
  String get aiGroupDraftGroupBriefSkill => 'Group operations';

  @override
  String get aiGroupDraftFaq => 'FAQ';

  @override
  String get aiGroupDraftAnnouncement => 'Announcement';

  @override
  String get aiGroupDraftActivityPlan => 'Activity plan';

  @override
  String get aiGroupDraftGenerate => 'Generate draft';

  @override
  String get aiGroupDraftGenerating => 'Generating draft…';

  @override
  String get aiGroupDraftWorking => 'Working…';

  @override
  String get aiGroupDraftSessionChanged =>
      'Your session changed. Reopen group management.';

  @override
  String get aiGroupDraftForbidden =>
      'This feature is available to active owners and admins of public groups.';

  @override
  String get aiGroupDraftConflict =>
      'The conversation or its sources changed. Refresh to continue.';

  @override
  String get aiGroupDraftUnavailable =>
      'Group drafts are temporarily unavailable. Refresh to try again.';

  @override
  String get aiGroupDraftQuota => 'AI request quota reached. Try again later.';

  @override
  String aiGroupDraftQuotaRetry({required String seconds}) {
    return 'AI request quota reached. Try again in $seconds seconds.';
  }

  @override
  String get aiGroupDraftGenerationSaved =>
      'The draft was saved. Refresh history to view it.';

  @override
  String get aiGroupDraftRequestFailed =>
      'Could not complete the request. Refresh history before retrying.';

  @override
  String get aiGroupDraftConversationMissing =>
      'This conversation is no longer available.';

  @override
  String get aiGroupDraftInsufficient =>
      'No public sources are available for this time window.';

  @override
  String get aiGroupDraftCancelled =>
      'Stopped waiting. Refresh history to see whether a draft was saved.';

  @override
  String get aiGroupDraftReview => 'Review and edit';

  @override
  String get aiGroupDraftReviewTitle => 'Review before posting to this group';

  @override
  String get aiGroupDraftDraftText => 'Post text';

  @override
  String get aiGroupDraftPublishAsAnnouncement =>
      'Post as a group announcement';

  @override
  String get aiGroupDraftConfirmPublish => 'Confirm post';

  @override
  String get aiGroupDraftPublished => 'Posted to this group.';

  @override
  String get aiGroupDraftSavedToCloud => 'Saved to this group’s cloud drafts.';

  @override
  String get aiGroupDraftSaveCloudFailed =>
      'Could not save the cloud draft. Try again.';

  @override
  String get aiGroupDraftPublishFailed =>
      'Could not confirm publication. Check group posts before retrying.';

  @override
  String get aiGroupDraftCheckGroupPosts => 'Open group posts';

  @override
  String get aiGroupDraftConfirmPublicationRetry =>
      'I checked the group feed and want to post again';

  @override
  String get aiGroupDraftReviewRestored =>
      'Your edits were kept. If the last result was uncertain, check group posts before posting again.';

  @override
  String get aiGroupDraftTooLong => 'Shorten the post to 4,000 bytes or less.';

  @override
  String aiGroupDraftDraftBytes({required String bytes}) {
    return '$bytes / 4,000 bytes';
  }

  @override
  String get aiGroupDraftOpenPost => 'View published post';

  @override
  String get aiGroupDraftPost => 'Post';

  @override
  String get aiGroupDraftComment => 'Comment';

  @override
  String get aiGroupDraftSources => 'Sources';

  @override
  String aiGroupDraftUsedTools({required String tools}) {
    return 'Tools used: $tools';
  }

  @override
  String get aiGroupDraftPublicSearch => 'Search public content';

  @override
  String get aiGroupDraftPublicStatistics => 'Count public activity';

  @override
  String get aiGroupDraftCommunitySentimentSummary =>
      'Summarize community sentiment';

  @override
  String get aiGroupDraftSourceUnavailable =>
      'This source is no longer available.';

  @override
  String get aiGroupDraftStaleDraft =>
      'The sources changed. This draft is unavailable.';

  @override
  String get groupNewPost => 'New post';

  @override
  String get groupPostsTitle => 'Group posts';

  @override
  String get groupFilterAllGroups => 'All groups';

  @override
  String get groupPostsLoadMore => 'Load more group posts';

  @override
  String get groupTypeAll => 'All';

  @override
  String get groupTypePinned => 'Pinned';

  @override
  String get groupTypeAnnouncement => 'Announcements';

  @override
  String get groupPin => 'Pin';

  @override
  String get groupUnpin => 'Unpin';

  @override
  String get groupNotifications => 'Group notifications';

  @override
  String get groupNotificationsHint =>
      'Receive post and comment notifications from this group';

  @override
  String get groupMemberUpdated => 'Member updated';

  @override
  String get groupMemberRemoved => 'Member removed';

  @override
  String get groupMemberApproved => 'Member approved';

  @override
  String get groupMemberRejected => 'Member rejected';

  @override
  String get groupChangeRole => 'Change role';

  @override
  String get groupMute => 'Mute';

  @override
  String get groupUnmute => 'Unmute';

  @override
  String get groupRemoveMember => 'Remove member';

  @override
  String get groupPendingMembers => 'Pending members';

  @override
  String get groupApproveMember => 'Approve member';

  @override
  String get groupRejectMember => 'Reject member';

  @override
  String get groupMemberSearch => 'Search loaded members';

  @override
  String get groupEmptyMembers => 'No members';

  @override
  String get groupTransferOwnership => 'Transfer ownership';

  @override
  String get groupOwnershipTransferred => 'Group ownership transferred';

  @override
  String get groupComposeHint => 'Share something with the group...';

  @override
  String get groupComposeAnnouncement => 'Publish as an announcement';

  @override
  String get groupComposeAddImage => 'Add image';

  @override
  String get groupComposeUploading => 'Uploading image';

  @override
  String get groupComposeRemoveImage => 'Remove image';

  @override
  String groupComposeImageNumber({required String number}) {
    return 'Image $number';
  }

  @override
  String get groupComposeAttachmentLimit =>
      'The combined image URLs are too long.';

  @override
  String get groupComposeAttachmentFailed =>
      'Could not upload the image. Try again.';

  @override
  String get groupComposeTooLong =>
      'Shorten the content to at most 4,000 bytes.';

  @override
  String get groupComposeSuccess => 'Published to the group.';

  @override
  String get groupComposeUnconfirmed =>
      'Could not confirm publication. Refresh the group feed before retrying.';

  @override
  String get groupNoPosts => 'No posts in this group';

  @override
  String get groupManage => 'Manage group';

  @override
  String get groupAuditTitle => 'Audit log';

  @override
  String get groupAuditEmpty => 'No audit entries on this page';

  @override
  String get groupAuditFailed => 'Could not load the audit log';

  @override
  String get groupAuditExpired =>
      'Your session changed. Reopen group management.';

  @override
  String groupAuditActor({required String id}) {
    return 'Actor #$id';
  }

  @override
  String groupAuditUser({required String id}) {
    return 'Target user #$id';
  }

  @override
  String groupAuditPost({required String id}) {
    return 'Target post #$id';
  }

  @override
  String groupAuditComment({required String id}) {
    return 'Target comment #$id';
  }

  @override
  String get groupAuditRetry => 'Retry';

  @override
  String get groupAuditPrevious => 'Previous page';

  @override
  String get groupAuditNext => 'Next page';

  @override
  String get groupUpdated => 'Group updated';

  @override
  String get groupInviteCreated => 'Invite created';

  @override
  String get groupInviteCodeHint =>
      'Share this invite code so others can join.';

  @override
  String get groupInviteCopied => 'Invite code copied';

  @override
  String get groupInviteHistoryTitle => 'Invite history';

  @override
  String get groupInviteHistoryFailed => 'Could not load invite history';

  @override
  String get groupInviteHistoryEmpty => 'No invites on this page';

  @override
  String get groupInviteHistoryExpires => 'Expires';

  @override
  String get groupInviteHistoryCopy => 'Copy invite code';

  @override
  String get groupInviteRecipientTitle => 'Invite a specific user';

  @override
  String get groupInviteRecipientQuery => 'Username or display name';

  @override
  String get groupInviteRecipientSearch => 'Search users';

  @override
  String get groupInviteRecipientMessage => 'Optional invitation message';

  @override
  String get groupInviteRecipientSend => 'Send invitation';

  @override
  String get groupInviteRecipientSent => 'Invitation sent';

  @override
  String get groupInviteRecipientEmpty => 'No matching users';

  @override
  String get groupInviteRecipientSearchFailed =>
      'Could not search users. Try again.';

  @override
  String get groupInviteRecipientRejected =>
      'Invitation rejected. Check the recipient and your group permissions.';

  @override
  String get groupInviteRecipientUnknown =>
      'Sending could not be confirmed. Check invite history before trying again.';

  @override
  String get groupInviteRecipientInvalidHours =>
      'The invitation must be valid for 1 to 8760 hours.';

  @override
  String get groupInviteRecipientMessageTooLong =>
      'The invitation message must fit within 200 UTF-8 bytes.';

  @override
  String get groupCreateInvite => 'Create invite';

  @override
  String get groupMembersTitle => 'Members';

  @override
  String get discoverTrendingTags => 'Trending tags';

  @override
  String get searchEmpty => 'No results found';

  @override
  String get accountAnalyticsTitle => 'Personal analysis';

  @override
  String get accountAnalyticsDescription =>
      'Review 14-day content performance and engagement for:';

  @override
  String get accountAnalyticsEmpty => 'No personal analytics yet';

  @override
  String get accountAnalyticsTotalPosts => 'Total posts';

  @override
  String get accountAnalyticsPostsThisWeek => 'Posts this week';

  @override
  String get accountAnalyticsLikesReceived => 'Likes received';

  @override
  String get accountAnalyticsLikesGiven => 'Likes given';

  @override
  String get accountAnalyticsCommentsMade => 'Comments made';

  @override
  String get accountAnalyticsEngagementScore => 'Engagement score';

  @override
  String get accountAnalyticsDailyTitle => 'Daily trend';

  @override
  String get accountAnalyticsDailyRange => 'Date range';

  @override
  String accountAnalyticsRangeDays({required String days}) {
    return 'Last $days days';
  }

  @override
  String get accountAnalyticsDailyFailed => 'Could not load daily analytics.';

  @override
  String get accountAnalyticsDailyDescription =>
      'Daily publishing, received engagement, and outgoing engagement.';

  @override
  String get accountAnalyticsDailyEmpty => 'No trend data yet';

  @override
  String get accountAnalyticsDailyPosts => 'Posts';

  @override
  String get accountAnalyticsDailyReceived => 'Received';

  @override
  String get accountAnalyticsDailyOutgoing => 'Outgoing';

  @override
  String get accountDataTitle => 'Data analysis';

  @override
  String get accountDataDescription =>
      'Review views, interactions, and like rate for your posts.';

  @override
  String get accountDataEmpty => 'No data analysis yet';

  @override
  String get accountDataEmptyContent => 'No text content';

  @override
  String get accountDataTotalPosts => 'Posts';

  @override
  String accountDataCoverage({
    required String confirmed,
    required String loaded,
  }) {
    return 'Statistics available for $confirmed of $loaded loaded posts';
  }

  @override
  String get accountDataAnalyticsUnavailable =>
      'Statistics unavailable for this post';

  @override
  String get accountDataTotalViews => 'Total views';

  @override
  String get accountDataTotalInteractions => 'Interactions';

  @override
  String get accountDataAvgLikeRate => 'Avg like rate';

  @override
  String get accountDataViews => 'Views';

  @override
  String get accountDataLikes => 'Likes';

  @override
  String get accountDataComments => 'Comments';

  @override
  String get accountDataReplies => 'Replies';

  @override
  String get accountDataRetweets => 'Reposts';

  @override
  String get accountDataEngagement => 'Engagement';

  @override
  String get accountDataLikeRate => 'Like rate';

  @override
  String get accountSessionsTitle => 'Sessions';

  @override
  String get accountSessionsRevoke => 'Sign out this device';

  @override
  String get accountSessionsRevokeOthers => 'Revoke others';

  @override
  String get accountSessionsRevokeOthersBody =>
      'Sign out from all other devices?';

  @override
  String get accountSessionsEmpty => 'No active sessions';

  @override
  String get accountSessionsRefresh => 'Refresh devices';

  @override
  String get accountSessionsPreviousPage => 'Previous page';

  @override
  String get accountSessionsNextPage => 'Next page';

  @override
  String get accountSessionsUnknownDevice => 'Unknown device';

  @override
  String get accountSessionsIp => 'IP';

  @override
  String get accountSessionsLast => 'Last';

  @override
  String get accountSecurityTitle => 'Security';

  @override
  String get accountSecuritySessionChanged =>
      'Your session changed. Reopen security settings to continue.';

  @override
  String get accountSecurityReopen => 'Reopen security settings';

  @override
  String get settingsReopen => 'Reopen settings';

  @override
  String get settingsSessionChanged =>
      'Your session changed. Reopen settings to continue.';

  @override
  String get settingsSaveUncertain =>
      'The save result could not be confirmed. Reload settings before making another change.';

  @override
  String get settingsPrivacyUnknownVisibility => 'Unknown value';

  @override
  String get accountSecurityReloadStatus => 'Reload status';

  @override
  String get accountSecurityStatusUnknown =>
      'Status is unknown. Reload before managing two-factor authentication.';

  @override
  String get accountSecurityStatusUnknownShort => 'Unknown';

  @override
  String get accountSecuritySetup2fa => 'Setup Two-Factor Authentication';

  @override
  String get accountSecuritySetup2faHint =>
      'Use an authenticator app like Google Authenticator';

  @override
  String get accountSecuritySetupSecret => 'Setup secret:';

  @override
  String get accountSecurityEnterCode => 'Enter code';

  @override
  String get accountSecurityEnabled => '2FA enabled';

  @override
  String get accountSecurityDisabled => '2FA disabled';

  @override
  String get accountSecurityTwoFactorEnabled =>
      'Enabled. A code or recovery code is required to disable it.';

  @override
  String get accountSecurityTwoFactorDisabled =>
      'Disabled. Verify your current password before setup.';

  @override
  String get accountSecurityCurrentPassword => 'Current password';

  @override
  String get accountSecurityStart2fa => 'Start setup';

  @override
  String get accountSecurityDisable2fa => 'Disable 2FA';

  @override
  String get accountSecurityCodeOrRecovery => 'Code or recovery code';

  @override
  String get accountSecurityRecoveryCodes => 'Recovery codes';

  @override
  String get accountSecurityRecoveryCodesHint =>
      'Save these recovery codes securely. Each can be used only once.';

  @override
  String get accountSecurityRecoveryCodesCopyAll => 'Copy all';

  @override
  String get accountSecurityRecoveryCodesCopied => 'Recovery codes copied';

  @override
  String get accountSecurityStatusOn => 'Enabled';

  @override
  String get accountSecurityStatusOff => 'Disabled';

  @override
  String get accountSecurityPasswordRequired => 'Enter your current password';

  @override
  String get accountSecurityDisableRequired =>
      'Enter your current password and code';

  @override
  String get accountSecurityChangeEmailTitle => 'Change email';

  @override
  String get accountSecurityChangeEmailHint =>
      'Send a verification code to the new email before changing it.';

  @override
  String get accountSecurityNewEmail => 'New email';

  @override
  String get accountSecurityChangeEmail => 'Change email';

  @override
  String get accountSecurityEmailRequired => 'Enter the new email';

  @override
  String get accountSecurityEmailChangeRequired =>
      'Enter the new email and verification code';

  @override
  String get accountSecurityEmailChanged =>
      'Email changed. Please sign in again';

  @override
  String get accountSecurityEmailCodeSent =>
      'Verification code sent to the new email';

  @override
  String get accountSecurityEmailReloginHint =>
      'You will need to sign in again after the change.';

  @override
  String get accountSecurityDeleteAccountTitle => 'Delete account';

  @override
  String get accountSecurityDeleteAccountHint =>
      'Deleting your account removes the current account and signs you out.';

  @override
  String get accountSecurityDeleteConfirmation => 'Type DELETE to confirm';

  @override
  String get accountSecurityDeleteRequired =>
      'Enter your current password and confirmation text';

  @override
  String get accountSecurityAccountDeleted => 'Account deleted';

  @override
  String get accountSecurityDeleteAccount => 'Delete account';

  @override
  String get accountStatementsTitle => 'Account statements';

  @override
  String get accountStatementsEmpty => 'No statements';

  @override
  String get accountStatementsSubmitAppeal => 'Submit appeal';

  @override
  String get accountStatementsAppealHint => 'Tell us why you appeal...';

  @override
  String get accountStatementsAppealSubmitted => 'Appeal submitted';

  @override
  String get accountStatementsAppeal => 'Appeal';

  @override
  String get termsTitle => 'Terms of Service';

  @override
  String get termsHeading => 'NekoTribe Terms';

  @override
  String get termsUpdated => 'Last updated: 2025-07-16';

  @override
  String get termsAcceptanceTitle => '1. Acceptance';

  @override
  String get termsAcceptanceBody =>
      'By using NekoTribe, you agree to follow these terms and the community rules that keep the service safe.';

  @override
  String get termsAccountsTitle => '2. Accounts';

  @override
  String get termsAccountsBody =>
      'You are responsible for your account activity, credentials, and the information you choose to publish.';

  @override
  String get termsConductTitle => '3. Conduct';

  @override
  String get termsConductBody =>
      'Do not harass others, publish illegal content, abuse platform features, or evade moderation actions.';

  @override
  String get termsTerminationTitle => '4. Termination';

  @override
  String get termsTerminationBody =>
      'Accounts or content may be limited when they violate safety, legal, or platform integrity requirements.';

  @override
  String get termsQuestionsTitle => '5. Questions';

  @override
  String get termsQuestionsBody =>
      'Use the feedback links in the About page or account statements flow if you need review or support.';

  @override
  String get aboutTitle => 'About NekoTribe';

  @override
  String get aboutDescription =>
      'Publish posts, join groups, chat in real time, receive notifications, and moderate content. Sign in to ask questions or write with AI. Group administrators can draft updates, and moderators can review AI recommendations.';

  @override
  String get aboutAi => 'AI assistants';

  @override
  String get aboutAiKnowledge => 'Knowledge Q&A';

  @override
  String get aboutAiKnowledgeSubtitle =>
      'Ask about public posts, comments, and platform rules.';

  @override
  String get aboutAiWriting => 'AI writing';

  @override
  String get aboutAiWritingSubtitle => 'Draft, edit, or summarize content.';

  @override
  String get aboutSocialFeed => 'Social feed';

  @override
  String get aboutGroups => 'Groups';

  @override
  String get aboutChat => 'Realtime chat';

  @override
  String get aboutSafety => 'Safety';

  @override
  String get aboutExplorePosts => 'Explore posts';

  @override
  String get aboutExplorePostsSubtitle =>
      'Browse public timeline and trending content.';

  @override
  String get aboutGroupsSubtitle =>
      'Open group discovery when you are signed in.';

  @override
  String get aboutTerms => 'Terms';

  @override
  String get aboutTermsSubtitle => 'Read the NekoTribe service terms.';

  @override
  String get aboutFeedback => 'In-app feedback';

  @override
  String get aboutFeedbackSubtitle =>
      'Submit bug reports, feature requests, or UX issues directly to the server.';

  @override
  String get aboutFeedbackCategory => 'Category';

  @override
  String get aboutFeedbackCatBug => 'Bug';

  @override
  String get aboutFeedbackCatFeature => 'Feature';

  @override
  String get aboutFeedbackCatUx => 'UX';

  @override
  String get aboutFeedbackCatOther => 'Other';

  @override
  String get aboutFeedbackSubject => 'Subject';

  @override
  String get aboutFeedbackSubjectHint =>
      'Summarize the issue or idea in one line';

  @override
  String get aboutFeedbackMessage => 'Details';

  @override
  String get aboutFeedbackMessageHint =>
      'Share reproduction steps or expected behavior (at least 5 characters)';

  @override
  String get aboutFeedbackSubmit => 'Submit feedback';

  @override
  String get aboutFeedbackSubmitted => 'Feedback saved to server';

  @override
  String get aboutFeedbackFailed =>
      'Failed to submit feedback. Please try again.';

  @override
  String get aboutFeedbackSignIn =>
      'Sign in to submit in-app feedback and view your submission history.';

  @override
  String get aboutFeedbackHistory => 'My submissions';

  @override
  String get aboutFeedbackEmpty => 'No in-app feedback submitted yet.';

  @override
  String get aboutFeedbackStatusOpen => 'Open';

  @override
  String get aboutFeedbackStatusAcknowledged => 'Acknowledged';

  @override
  String get aboutFeedbackStatusResolved => 'Resolved';

  @override
  String get billingCurrentPlan => 'Current plan';

  @override
  String get billingFree => 'Free';

  @override
  String get billingNextDate => 'Next billing date';

  @override
  String get billingStatus => 'Billing status';

  @override
  String get billingActive => 'Active';

  @override
  String get billingPending => 'Pending';

  @override
  String get billingPaid => 'Paid';

  @override
  String get billingHistory => 'Billing history';

  @override
  String get billingDemoNotice =>
      'Demo data aligned with web; not real charges';

  @override
  String get proWorkspace => 'Upgrade-ready workspace';

  @override
  String get proDescription =>
      'NekoTribe Pro surfaces AI assistance, realtime collaboration, advanced safety tooling, and higher operational limits when billing is enabled.';

  @override
  String get proAiTitle => 'AI sentiment workflows';

  @override
  String get proAiSubtitle =>
      'Tune model output from account settings and composer flows.';

  @override
  String get proRealtimeTitle => 'Realtime community tools';

  @override
  String get proRealtimeSubtitle =>
      'Direct messages and group channels stay available on every platform.';

  @override
  String get proSafetyTitle => 'Safety dashboard';

  @override
  String get proSafetySubtitle =>
      'Moderation queues, appeals, and reports share one mobile-friendly surface.';

  @override
  String get proViewBilling => 'View billing';

  @override
  String get proDemoNotice => 'Feature overview; payments not enabled';

  @override
  String get moderationTitle => 'Moderation';

  @override
  String get moderationPending => 'Pending';

  @override
  String get moderationApproved => 'Approved';

  @override
  String get moderationRejected => 'Rejected';

  @override
  String get moderationTabsOverview => 'Overview';

  @override
  String get moderationAiOpsTitle => 'AI operations';

  @override
  String get moderationAiOpsBackend => 'Backend';

  @override
  String get moderationAiOpsRevision => 'Revision';

  @override
  String get moderationAiOpsQuota => 'Service quota';

  @override
  String get moderationAiOpsIndex => 'Knowledge index';

  @override
  String get moderationAiOpsPoints => 'Vector points';

  @override
  String get moderationAiOpsFeedback => 'Moderation feedback by model version';

  @override
  String get moderationAiOpsUnavailable => 'Unavailable';

  @override
  String get moderationAiOpsKnowledge => 'Knowledge';

  @override
  String get moderationAiOpsWriting => 'Writing';

  @override
  String get moderationAiOpsGroup => 'Group operations';

  @override
  String get moderationAiOpsModeration => 'Moderation';

  @override
  String get moderationAiOpsUnconfigured => 'Unconfigured';

  @override
  String get moderationAiOpsMissingCredential => 'Credential unavailable';

  @override
  String get moderationAiOpsUnreachable => 'Provider unreachable';

  @override
  String get moderationAiOpsModelUnavailable => 'Model unavailable';

  @override
  String get moderationAiOpsReady => 'Ready';

  @override
  String get moderationAiOpsSyncing => 'Syncing';

  @override
  String get moderationAiOpsPruning => 'Pruning';

  @override
  String get moderationAiOpsWaiting => 'Waiting';

  @override
  String get moderationAiOpsStopped => 'Stopped';

  @override
  String get moderationAiOpsHelpful => 'Helpful';

  @override
  String get moderationAiOpsIncorrect => 'Incorrect';

  @override
  String get moderationAiOpsInsufficient => 'Insufficient';

  @override
  String get moderationTabsContent => 'Content';

  @override
  String get moderationTabsReports => 'Reports';

  @override
  String get moderationTabsUsers => 'Users';

  @override
  String get moderationTabsAppeals => 'Appeals';

  @override
  String get moderationTabsSettings => 'Settings';

  @override
  String get moderationStatsEmpty => 'No stats';

  @override
  String get moderationStatsPending => 'Pending';

  @override
  String get moderationStatsApproved => 'Approved';

  @override
  String get moderationStatsRejected => 'Rejected';

  @override
  String get moderationStatsFlagged => 'Flagged';

  @override
  String get moderationStatsTodayProcessed => 'Today processed';

  @override
  String get moderationStatsOpenReports => 'Open reports';

  @override
  String get moderationStatsAvgMinutes => 'Avg minutes';

  @override
  String get moderationStatsAppealSuccess => 'Appeal success';

  @override
  String get moderationContentEmpty => 'No content records';

  @override
  String get moderationContentFilters => 'Filter cases';

  @override
  String get moderationContentSearch => 'Search posts or authors';

  @override
  String get moderationContentFilterStatus => 'Case status';

  @override
  String get moderationContentFilterPriority => 'Priority';

  @override
  String get moderationContentFilterReason => 'Report reason';

  @override
  String get moderationContentFilterDate => 'Reported date';

  @override
  String get moderationContentFilterSort => 'Sort';

  @override
  String get moderationContentOptionPending => 'Pending';

  @override
  String get moderationContentOptionApproved => 'Approved';

  @override
  String get moderationContentOptionRejected => 'Rejected';

  @override
  String get moderationContentOptionFlagged => 'Flagged';

  @override
  String get moderationContentOptionRemoved => 'Removed';

  @override
  String get moderationContentOptionRestored => 'Restored';

  @override
  String get moderationContentOptionLow => 'Low';

  @override
  String get moderationContentOptionNormal => 'Normal';

  @override
  String get moderationContentOptionHigh => 'High';

  @override
  String get moderationContentOptionUrgent => 'Urgent';

  @override
  String get moderationContentOptionToday => 'Today';

  @override
  String get moderationContentOptionYesterday => 'Yesterday';

  @override
  String get moderationContentOptionWeek => 'Last 7 days';

  @override
  String get moderationContentOptionMonth => 'Last 30 days';

  @override
  String get moderationContentOptionNewest => 'Newest first';

  @override
  String get moderationContentOptionOldest => 'Oldest first';

  @override
  String get moderationContentOptionMostReports => 'Most reported';

  @override
  String get moderationContentOptionMostEngagement => 'Most engagement';

  @override
  String get moderationContentReports => 'Reports';

  @override
  String moderationContentSentiment({
    required String confidence,
    required String label,
  }) {
    return 'Sentiment: $label · $confidence';
  }

  @override
  String get moderationContentSentimentNegative => 'Negative';

  @override
  String get moderationContentSentimentNeutral => 'Neutral';

  @override
  String get moderationContentSentimentPositive => 'Positive';

  @override
  String get moderationReject => 'Reject';

  @override
  String get moderationApprove => 'Approve';

  @override
  String get moderationBulkTitle => 'Moderate selected posts';

  @override
  String get moderationAssignmentOwner => 'Assigned to';

  @override
  String get moderationAssignmentUnassigned => 'Unassigned';

  @override
  String get moderationAssignmentClaim => 'Claim case';

  @override
  String get moderationAssignmentRelease => 'Release case';

  @override
  String get moderationAssignmentClaimDone => 'Case claimed';

  @override
  String get moderationAssignmentReleaseDone => 'Case released';

  @override
  String get moderationBulkSelected => 'Selected posts';

  @override
  String get moderationBulkSelectPost => 'Select post';

  @override
  String get moderationBulkAction => 'Moderation action';

  @override
  String get moderationBulkNote => 'Note';

  @override
  String get moderationBulkNoteTooLong => 'Use at most 1,000 UTF-8 bytes';

  @override
  String get moderationBulkApprove => 'Approve reports and take posts down';

  @override
  String get moderationBulkReject => 'Reject reports and restore posts';

  @override
  String get moderationBulkFlag => 'Flag for review';

  @override
  String get moderationBulkRemove => 'Take posts down';

  @override
  String get moderationBulkRestore => 'Restore posts';

  @override
  String get moderationBulkProcessed => 'Posts processed';

  @override
  String get moderationReportsEmpty => 'No open reports';

  @override
  String get moderationReportsEmptyResolved => 'No resolved reports';

  @override
  String get moderationReportsFilterOpen => 'Pending';

  @override
  String get moderationReportsFilterResolved => 'Resolved';

  @override
  String get moderationReportsDismiss => 'Dismiss report';

  @override
  String get moderationReportsResolve => 'Resolve report';

  @override
  String get moderationReportsReopen => 'Reopen';

  @override
  String get moderationUsersSearch => 'Search users';

  @override
  String get moderationUsersActive => 'Active';

  @override
  String get moderationUsersSuspended => 'Suspended';

  @override
  String get moderationUsersDisabled => 'Disabled';

  @override
  String get moderationUsersPending => 'Pending';

  @override
  String get moderationUsersSortNewest => 'Newest first';

  @override
  String get moderationUsersSortOldest => 'Oldest first';

  @override
  String get moderationUsersSortReports => 'Most reported';

  @override
  String get moderationUsersEmpty => 'No users';

  @override
  String get moderationUsersReports => 'reports';

  @override
  String get moderationUsersRestriction => 'restriction';

  @override
  String get moderationUsersReasonNote => 'Reason / note';

  @override
  String get moderationUsersDurationHours => 'Duration hours';

  @override
  String get moderationUsersDurationDefault => 'Leave blank to use the default';

  @override
  String get moderationUsersDurationInvalid =>
      'Enter a valid whole number of hours.';

  @override
  String get moderationUsersAddNote => 'Add note';

  @override
  String get moderationUsersBan => 'Ban';

  @override
  String get moderationUsersUnban => 'Unban';

  @override
  String get moderationUsersMute => 'Mute';

  @override
  String get moderationUsersUnmute => 'Unmute';

  @override
  String get moderationAppealsEmpty => 'No appeals found';

  @override
  String get moderationAppealsApprove => 'Approve appeal';

  @override
  String get moderationAppealsReject => 'Reject appeal';

  @override
  String get moderationAppealsResponseHint => 'Optional admin response';

  @override
  String get moderationSettingsTitle => 'Moderation Settings';

  @override
  String get moderationSettingsDescription =>
      'Configure automation thresholds, workflow constraints, and default penalties.';

  @override
  String get moderationSettingsEmpty => 'No moderation settings';

  @override
  String get moderationSettingsSaved => 'Moderation settings saved';

  @override
  String get moderationSettingsDefinitionsAutoHideReportThresholdLabel =>
      'Report escalation threshold';

  @override
  String get moderationSettingsDefinitionsAutoHideReportThresholdDescription =>
      'Raise content review priority when this many distinct people have open reports. Set to 0 to disable.';

  @override
  String get moderationSettingsDefinitionsRequireNoteOnRejectLabel =>
      'Require rejection note';

  @override
  String get moderationSettingsDefinitionsRequireNoteOnRejectDescription =>
      'Moderators should leave a note when rejecting or removing content.';

  @override
  String get moderationSettingsDefinitionsAllowModeratorClaimLabel =>
      'Allow queue claiming';

  @override
  String get moderationSettingsDefinitionsAllowModeratorClaimDescription =>
      'Moderators can claim and release records in the moderation queue.';

  @override
  String get moderationSettingsDefinitionsDefaultMuteHoursLabel =>
      'Default mute duration';

  @override
  String get moderationSettingsDefinitionsDefaultMuteHoursDescription =>
      'Default number of hours for user mute actions.';

  @override
  String get sentimentTitle => 'Sentiment';

  @override
  String get sentimentPredict => 'Analyze';

  @override
  String get sentimentActionsPredict => 'AI sentiment';

  @override
  String get sentimentActionsRetryPredict => 'Analyze again';

  @override
  String get sentimentIntro =>
      'Analyze sentiment of text using SentimentFlow models.';

  @override
  String get sentimentDisabled =>
      'SentimentFlow is not enabled on this server.';

  @override
  String get sentimentPredictionTitle => 'AI sentiment';

  @override
  String get sentimentPredictionLoading => 'Analyzing text...';

  @override
  String get sentimentPredictionIntegrationDisabled =>
      'SentimentFlow is disabled or not configured.';

  @override
  String get sentimentPredictionEmptyText => 'Enter text to analyze.';

  @override
  String get sentimentPredictionFailed => 'Sentiment analysis failed';

  @override
  String get sentimentPredictionDisabledTitle =>
      'AI sentiment is disabled for this account';

  @override
  String get sentimentPredictionDisabledDescription =>
      'Enable SentimentFlow preferences in account settings first.';

  @override
  String get sentimentPredictionPrimaryLabel => 'Primary sentiment';

  @override
  String get sentimentPredictionConfidence => 'Confidence';

  @override
  String get sentimentPredictionModel => 'Model';

  @override
  String get sentimentPredictionTiming => 'Timing';

  @override
  String get sentimentModel => 'Model';

  @override
  String get sentimentTextToAnalyze => 'Text to analyze';

  @override
  String get sentimentTextHint => 'Enter the content you want to analyze…';

  @override
  String get sentimentReturnProbs => 'Return probabilities';

  @override
  String get sentimentReturnProbsHint =>
      'Include per-class probability distribution.';

  @override
  String get sentimentIncludeMetadata => 'Include metadata';

  @override
  String get sentimentIncludeMetadataHint =>
      'Attach inference details from the model.';

  @override
  String get sentimentResult => 'Result';

  @override
  String get sentimentConfidence => 'Confidence';

  @override
  String get sentimentProbabilities => 'Probabilities';

  @override
  String get sentimentMetadata => 'Metadata';

  @override
  String get endpointTitle => 'Server endpoint';

  @override
  String get endpointCurrent => 'Current endpoint';

  @override
  String get endpointPresets => 'Presets';

  @override
  String get endpointCustomSection => 'Custom endpoint';

  @override
  String get endpointCustom => 'Custom';

  @override
  String get endpointApplyCustom => 'Save custom';

  @override
  String get endpointUseSameOrigin => 'Use API origin for realtime and files';

  @override
  String get endpointFollowsApi => 'Follows the API address';

  @override
  String get endpointMixedTransport =>
      'This page uses HTTPS. Use HTTPS for the remote API and media, and WSS for realtime.';

  @override
  String get endpointInvalidAddresses =>
      'Use HTTP or HTTPS for API and files, and WS or WSS for realtime. Omit credentials, query strings, and fragments.';

  @override
  String get endpointSaveFailed => 'Could not save the endpoint. Try again.';

  @override
  String get endpointCheckReadiness => 'Check API and media';

  @override
  String get endpointReadinessChecking => 'Checking API and media…';

  @override
  String get endpointReadinessReady => 'The API is ready.';

  @override
  String get endpointReadinessUnavailable =>
      'The service responded but is not ready.';

  @override
  String get endpointReadinessUnsupported =>
      'The readiness response was unexpected. Check the API base URL and proxy prefix.';

  @override
  String get endpointReadinessUnreachable =>
      'Could not read backend readiness. Check the address and network.';

  @override
  String get endpointMediaReadinessReady => 'Public media is reachable.';

  @override
  String get endpointMediaReadinessUnavailable =>
      'The media service is unavailable.';

  @override
  String get endpointMediaReadinessUnsupported =>
      'This media address did not return a compatible default avatar.';

  @override
  String get endpointMediaReadinessUnreachable =>
      'Could not read public media. Check the address, network or CORS settings.';

  @override
  String get endpointReset => 'Reset to default';

  @override
  String get endpointHint =>
      'Switching rebuilds the network layer immediately. If the new endpoint points at a different backend, you may need to sign in again. All URLs are sourced from assets/config/app_config.json + SharedPreferences — none are hardcoded in source.';

  @override
  String get b13MediaModeS3 => 'S3 Direct';

  @override
  String get b13MediaModeLocal => 'Local Upload';

  @override
  String get b13MediaStageHashing => 'Computing SHA-256…';

  @override
  String get b13MediaStageInitializing => 'Requesting multipart plan…';

  @override
  String get b13MediaStageUploadingLocal => 'Uploading directly…';

  @override
  String b13MediaStageUploadingParts({
    required String current,
    required String total,
  }) {
    return 'Uploading part $current / $total…';
  }

  @override
  String get b13MediaStageCompleting => 'Verifying and generating previews…';

  @override
  String get b13MediaStageCompleted => 'Upload complete';

  @override
  String get b13MediaStageFailed => 'Upload interrupted';

  @override
  String get b13MediaStageCancelled => 'Upload cancelled';

  @override
  String get b13MediaCancelUpload => 'Cancel upload';

  @override
  String get b13MediaRetryUpload => 'Retry upload';

  @override
  String get b13MediaSheetTitle => 'Multipart Media Upload';

  @override
  String get b31CommonUnavailable =>
      'This B3.1 capability is not enabled on this server yet.';

  @override
  String get b31SectionTitle => 'B3.1 Push, Lists & Exports';

  @override
  String get b31PushTitle => 'Web Push & Preferences';

  @override
  String get b31PushChannelPush => 'Real-time community alerts';

  @override
  String get b31PushCategories => 'Alert categories';

  @override
  String get b31PushScope =>
      'Muting keeps inbox items and messages. Login alerts follow security settings. Equal times mute all day.';

  @override
  String get b31PushMentions => 'Mentions';

  @override
  String get b31PushReplies => 'Comments and replies';

  @override
  String get b31PushLikes => 'Likes';

  @override
  String get b31PushFollows => 'New followers';

  @override
  String get b31PushDirectMessages => 'Direct messages';

  @override
  String get b31PushGroupEvents => 'Group activity';

  @override
  String get b31PushQuietHours => 'Quiet hours';

  @override
  String get b31PushQuietStart => 'Start (HH:MM)';

  @override
  String get b31PushQuietEnd => 'End (HH:MM)';

  @override
  String get b31PushTimezone => 'IANA timezone';

  @override
  String get b31PushSubscriptions => 'Registered devices and browsers';

  @override
  String get b31PushBrowserHint =>
      'Add browsers on the web. Removing a registration leaves system and browser permissions unchanged.';

  @override
  String get b31PushNativeRegistering =>
      'Enabling push notifications on this device…';

  @override
  String get b31PushNativeRegistered =>
      'Push notifications are enabled on this device.';

  @override
  String get b31PushNativeDenied =>
      'Notifications are blocked. Allow them in system settings, then turn alerts back on.';

  @override
  String get b31PushNativeUnsupported =>
      'This device does not support native push. You can still check your inbox.';

  @override
  String get b31PushNativeFailed =>
      'Could not register this device for push. Try again later.';

  @override
  String get b31PushNativeFcm => 'Android device';

  @override
  String get b31PushNativeApns => 'Apple device';

  @override
  String get b31PushRemove => 'Remove from this account';

  @override
  String get b31PushUnknownProvider => 'Unknown push service';

  @override
  String get b31PushSessionChanged => 'Account changed. Reopen settings.';

  @override
  String get b31PushLoadFailed => 'Failed to load push preferences.';

  @override
  String get b31PushSaveFailed => 'Failed to save changes.';

  @override
  String get b31PushDeleteFailed => 'Failed to delete subscription.';

  @override
  String get b31ListsTitle => 'Custom User Lists';

  @override
  String get b31ListsNameLabel => 'List name';

  @override
  String get b31ListsPrivate => 'Private';

  @override
  String get b31ListsPublic => 'Public';

  @override
  String get b31ListsCreate => 'Create list';

  @override
  String get b31ListsSearchHint => 'Search by name or username';

  @override
  String get b31ListsNoResults => 'No matching users.';

  @override
  String get b31ListsSearchFailed => 'Could not search users. Try again.';

  @override
  String get b31ListsRemoveMember => 'Remove member';

  @override
  String get b31ListsEmptyTimeline => 'No visible posts in this list.';

  @override
  String get b31ListsOpenPost => 'View post';

  @override
  String get b31ListsAddMember => 'Add member';

  @override
  String get b31ListsLoadFailed => 'Failed to load lists.';

  @override
  String get b31ListsSaveFailed => 'Failed to update list.';

  @override
  String get b31ThreadComposeAction => 'Compose post thread';

  @override
  String get b31ThreadComposeTitle => 'Create Post Thread';

  @override
  String get b31ThreadViewAction => 'View thread';

  @override
  String get b31ThreadViewTitle => 'Post Thread';

  @override
  String get b31ThreadFollowers => 'Followers';

  @override
  String get b31ThreadPublish => 'Publish thread';

  @override
  String get b31ThreadCreated => 'Post thread published';

  @override
  String get b31ThreadCreateFailed => 'Failed to publish thread.';

  @override
  String get b31ThreadLoadFailed => 'Failed to load thread.';

  @override
  String get b31ExportsTitle => 'Async Account Exports';

  @override
  String get b31ExportsStart => 'Start export';

  @override
  String get b31ExportsRecover => 'Find latest export';

  @override
  String get b31ExportsNone => 'No recent export is available.';

  @override
  String get b31ExportsStatusPending => 'Queued';

  @override
  String get b31ExportsStatusRunning => 'Generating';

  @override
  String get b31ExportsStatusReady => 'Ready';

  @override
  String get b31ExportsStatusExpired => 'Expired';

  @override
  String get b31ExportsStatusFailed => 'Export failed';

  @override
  String get b31ExportsAgain => 'Export again';

  @override
  String get b31ExportsFailedAt => 'Failed at';

  @override
  String get b31ExportsFailure =>
      'We couldn\'t create your archive. You can start a new export now.';

  @override
  String get b31ExportsDownload => 'Download archive';

  @override
  String get b31ExportsConflict =>
      'An active export job is already running (409).';

  @override
  String get b31ExportsNotReady => 'Export archive is not ready yet.';

  @override
  String get b31ExportsExpired => 'Export download expired after 24h (410).';

  @override
  String get b31ExportsCreateFailed => 'Failed to create export job.';

  @override
  String get b31ExportsDownloadFailed => 'Failed to download export archive.';

  @override
  String get b31ExportsRefreshFailed =>
      'Could not refresh export status. Try again.';

  @override
  String get b31ExportsSaveFailed =>
      'Could not save the file. Check the location and free space.';

  @override
  String get b31ExportsSaved => 'Export file saved.';

  @override
  String get b31ExportsRequested =>
      'Download requested. Check your browser for progress.';

  @override
  String get b31ExportsCancelled => 'Save cancelled.';

  @override
  String get b21CollectionsTitle => 'Bookmark Collections';

  @override
  String get b21CollectionsAll => 'All Bookmarks';

  @override
  String get b21CollectionsUnassigned => 'Unassigned';

  @override
  String get b21CollectionsCreate => 'New';

  @override
  String get b21CollectionsRefresh => 'Refresh collections';

  @override
  String get b21CollectionsCreateTitle => 'Create Collection';

  @override
  String get b21CollectionsEditTitle => 'Edit Collection';

  @override
  String get b21CollectionsNameLabel => 'Name';

  @override
  String get b21CollectionsDescriptionLabel => 'Description (optional)';

  @override
  String get b21CollectionsDeleteTitle => 'Delete collection?';

  @override
  String get b21CollectionsDeleteDescription =>
      'Removes this grouping only; posts remain bookmarked.';

  @override
  String get b21CollectionsDeleted => 'Collection deleted';

  @override
  String get b21CollectionsConflict =>
      'Duplicate collection name or maximum of 50 collections reached.';

  @override
  String get b21CollectionsUnavailable =>
      'Bookmark collections service is unavailable.';

  @override
  String get b21CollectionsPickerButton => 'Collections';

  @override
  String get b21CollectionsPickerTitle => 'Manage Collections';

  @override
  String get b21CollectionsEmpty => 'No collections yet. Create one above.';

  @override
  String get b21CollectionsValidationNameRequired =>
      'Collection name is required.';

  @override
  String get b21CollectionsValidationNameTooLong =>
      'Collection name must be at most 40 characters.';

  @override
  String get b21CollectionsValidationDescriptionTooLong =>
      'Description must be at most 160 characters.';

  @override
  String get b21CollectionsValidationControlChars =>
      'Control characters are not allowed.';

  @override
  String get b21CollectionsValidationInvalid =>
      'Please check collection input.';

  @override
  String get b21RevisionsButton => 'Edit History';

  @override
  String get b21RevisionsTitle => 'Post Edit History';

  @override
  String get b21RevisionsDescription =>
      'View archived versions retained for the past 90 days.';

  @override
  String get b21RevisionsEmpty => 'No archived edit revisions yet.';

  @override
  String get b21RevisionsNotFound =>
      'This post is unavailable or cannot be viewed.';

  @override
  String get b21RevisionsUnavailable => 'Edit history service is unavailable.';

  @override
  String get b21RevisionsLoadOlder => 'Load older revisions';

  @override
  String get b21RevisionsNoText => '(No plain text content)';

  @override
  String get b22CommonUnavailable =>
      'This chat discovery feature is not enabled on this server yet.';

  @override
  String get b22CommonLoadMore => 'Load more';

  @override
  String get b22SearchOpenAction => 'Global message search';

  @override
  String get b22SearchTitle => 'Global Message Search';

  @override
  String get b22SearchPlaceholder => 'Search messages...';

  @override
  String get b22SearchSubmit => 'Search';

  @override
  String get b22SearchInitialHint =>
      'Enter a keyword to search across channel and direct messages.';

  @override
  String get b22SearchEmpty => 'No matching chat messages found.';

  @override
  String get b22SearchNonTextHit => '[Non-text message]';

  @override
  String get b22SearchValidationEmpty => 'Please enter a search keyword.';

  @override
  String get b22SearchValidationTooLong =>
      'Search keyword cannot exceed 400 UTF-8 bytes.';

  @override
  String get b22SearchLoadFailed => 'Failed to search messages.';

  @override
  String get b22SearchJumpNotice => 'Load this conversation in the list first.';

  @override
  String get b22SearchScopeAll => 'All';

  @override
  String get b22SearchScopeChannel => 'Channels';

  @override
  String get b22SearchScopeDirect => 'Direct';

  @override
  String get b22ThreadOpenAction => 'Open thread';

  @override
  String get b22ThreadTitle => 'Message Thread';

  @override
  String get b22ThreadEmptyReplies => 'No replies in this thread yet.';

  @override
  String get b22ThreadReplyPlaceholder => 'Reply in thread...';

  @override
  String get b22ThreadSendReply => 'Send reply';

  @override
  String get b22ThreadLoadFailed => 'Failed to load thread.';

  @override
  String get b22ThreadReplyFailed => 'Failed to send thread reply.';

  @override
  String get b22CallHistoryOpenAction => 'Call history';

  @override
  String get b22CallHistoryTitle => 'My Call History';

  @override
  String get b22CallHistoryEmpty => 'No call history yet.';

  @override
  String get b22CallHistoryLoadFailed => 'Failed to load call history.';

  @override
  String get b22CallHistoryDirectionIncoming => 'Incoming';

  @override
  String get b22CallHistoryDirectionOutgoing => 'Outgoing';

  @override
  String get b22CallHistoryModeVoice => 'Voice';

  @override
  String get b22CallHistoryModeVideo => 'Video';

  @override
  String get b22CallHistoryOutcomeCompleted => 'Completed';

  @override
  String get b22CallHistoryOutcomeDeclined => 'Declined';

  @override
  String get b22CallHistoryOutcomeCanceled => 'Canceled';

  @override
  String get b22CallHistoryOutcomeMissed => 'Missed';

  @override
  String get b22CallHistoryOutcomeDisconnected => 'Disconnected';

  @override
  String get b23CommonUnavailable =>
      'This AI reading feature is not enabled on this server yet.';

  @override
  String get b23TranslateButton => 'Translate';

  @override
  String get b23TranslateTitle => 'AI Translation';

  @override
  String get b23TranslateTargetLabel => 'Target language';

  @override
  String get b23TranslateRun => 'Translate';

  @override
  String get b23TranslateFailed => 'Failed to translate text.';

  @override
  String get b23PostSummaryButton => 'AI Summary';

  @override
  String get b23PostSummaryTitle => 'AI Reading Summary';

  @override
  String get b23PostSummaryIncludeComments => 'Include comments in summary';

  @override
  String get b23PostSummaryEmpty => 'No summarizable content found.';

  @override
  String get b23PostSummaryFailed => 'Failed to summarize post.';

  @override
  String get b23ChannelDigestButton => 'Channel digest';

  @override
  String get b23ChannelDigestTitle => 'Channel Message Digest';

  @override
  String get b23ChannelDigestEmpty =>
      'No summarizable messages in this window.';

  @override
  String get b23ChannelDigestFailed => 'Failed to generate channel digest.';

  @override
  String get b23KnowledgeOpenAction => 'Knowledge docs';

  @override
  String get b23KnowledgeTitle => 'Group Knowledge Docs';

  @override
  String get b23KnowledgeNewDoc => 'New';

  @override
  String get b23KnowledgeEmpty => 'No group knowledge docs yet.';

  @override
  String get b23KnowledgeLoadMore => 'Load more';

  @override
  String get b23KnowledgeLoadFailed => 'Failed to load knowledge docs.';

  @override
  String get b23KnowledgeSaveFailed => 'Failed to save knowledge doc.';

  @override
  String get b23KnowledgeDeleteFailed => 'Failed to delete knowledge doc.';

  @override
  String get b23KnowledgeConflict =>
      'Revision conflict (409). Reload latest before saving.';

  @override
  String get b23KnowledgeReload => 'Reload';

  @override
  String get b23KnowledgeTitleLabel => 'Title';

  @override
  String get b23KnowledgeContentLabel => 'Content';

  @override
  String get discoverRecommendedGroups => 'Recommended groups';

  @override
  String get commandPaletteHint => 'Search or jump to a page';

  @override
  String get billingSandboxTitle => 'Subscription sandbox';

  @override
  String get billingSandboxNotice =>
      'Simulation only. No charges or changes to live usage.';

  @override
  String billingSandboxComparison({required String seconds}) {
    return 'Request limits per $seconds seconds';
  }

  @override
  String billingSandboxCycle({required String days}) {
    return '$days-day cycle';
  }

  @override
  String get billingSandboxInvoices => 'Simulated invoices';

  @override
  String get billingSandboxEmpty => 'No invoices';

  @override
  String get billingSandboxCancel => 'Cancel auto-renewal';

  @override
  String get billingSandboxRefresh => 'Refresh subscription';

  @override
  String get billingSandboxNone => 'No subscription';

  @override
  String get billingSandboxActive => 'Active';

  @override
  String get billingSandboxPendingPayment => 'Pending simulated payment';

  @override
  String get billingSandboxPastDue => 'Past due';

  @override
  String get billingSandboxCancelAtPeriodEnd => 'Auto-renewal off until expiry';

  @override
  String get billingSandboxCanceled => 'Canceled';

  @override
  String get billingSandboxExpired => 'Expired';

  @override
  String get socialVnext2ProfileCover => 'Profile cover';

  @override
  String get socialVnext2Status => 'User status';

  @override
  String get socialVnext2AddReaction => 'Add reaction';

  @override
  String get socialVnext2UndoReaction => 'Remove reaction';
}
