import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:intl/intl.dart' as intl;

import 'arb_localizations_en.dart';
import 'arb_localizations_zh.dart';

// ignore_for_file: type=lint

/// Callers can lookup localized strings with an instance of ArbLocalizations
/// returned by `ArbLocalizations.of(context)`.
///
/// Applications need to include `ArbLocalizations.delegate()` in their app's
/// `localizationDelegates` list, and the locales they support in the app's
/// `supportedLocales` list. For example:
///
/// ```dart
/// import 'generated/arb_localizations.dart';
///
/// return MaterialApp(
///   localizationsDelegates: ArbLocalizations.localizationsDelegates,
///   supportedLocales: ArbLocalizations.supportedLocales,
///   home: MyApplicationHome(),
/// );
/// ```
///
/// ## Update pubspec.yaml
///
/// Please make sure to update your pubspec.yaml to include the following
/// packages:
///
/// ```yaml
/// dependencies:
///   # Internationalization support.
///   flutter_localizations:
///     sdk: flutter
///   intl: any # Use the pinned version from flutter_localizations
///
///   # Rest of dependencies
/// ```
///
/// ## iOS Applications
///
/// iOS applications define key application metadata, including supported
/// locales, in an Info.plist file that is built into the application bundle.
/// To configure the locales supported by your app, you’ll need to edit this
/// file.
///
/// First, open your project’s ios/Runner.xcworkspace Xcode workspace file.
/// Then, in the Project Navigator, open the Info.plist file under the Runner
/// project’s Runner folder.
///
/// Next, select the Information Property List item, select Add Item from the
/// Editor menu, then select Localizations from the pop-up menu.
///
/// Select and expand the newly-created Localizations item then, for each
/// locale your application supports, add a new item and select the locale
/// you wish to add from the pop-up menu in the Value field. This list should
/// be consistent with the languages listed in the ArbLocalizations.supportedLocales
/// property.
abstract class ArbLocalizations {
  ArbLocalizations(String locale)
    : localeName = intl.Intl.canonicalizedLocale(locale.toString());

  final String localeName;

  static ArbLocalizations? of(BuildContext context) {
    return Localizations.of<ArbLocalizations>(context, ArbLocalizations);
  }

  static const LocalizationsDelegate<ArbLocalizations> delegate =
      _ArbLocalizationsDelegate();

  /// A list of this localizations delegate along with the default localizations
  /// delegates.
  ///
  /// Returns a list of localizations delegates containing this delegate along with
  /// GlobalMaterialLocalizations.delegate, GlobalCupertinoLocalizations.delegate,
  /// and GlobalWidgetsLocalizations.delegate.
  ///
  /// Additional delegates can be added by appending to this list in
  /// MaterialApp. This list does not have to be used at all if a custom list
  /// of delegates is preferred or required.
  static const List<LocalizationsDelegate<dynamic>> localizationsDelegates =
      <LocalizationsDelegate<dynamic>>[
        delegate,
        GlobalMaterialLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
      ];

  /// A list of this localizations delegate's supported locales.
  static const List<Locale> supportedLocales = <Locale>[
    Locale('en'),
    Locale('zh'),
  ];

  /// No description provided for @draftDiscardLocal.
  ///
  /// In en, this message translates to:
  /// **'Discard local draft'**
  String get draftDiscardLocal;

  /// No description provided for @draftConfirmDiscardLocal.
  ///
  /// In en, this message translates to:
  /// **'Clear the editor text and this device’s local draft?'**
  String get draftConfirmDiscardLocal;

  /// No description provided for @draftDiscardLocalError.
  ///
  /// In en, this message translates to:
  /// **'Could not remove the local draft from this device.'**
  String get draftDiscardLocalError;

  /// No description provided for @postMarkdownOption.
  ///
  /// In en, this message translates to:
  /// **'Markdown long-form post'**
  String get postMarkdownOption;

  /// No description provided for @postMarkdownBody.
  ///
  /// In en, this message translates to:
  /// **'Markdown body'**
  String get postMarkdownBody;

  /// No description provided for @postMarkdownBytes.
  ///
  /// In en, this message translates to:
  /// **'{used} / {maximum} bytes'**
  String postMarkdownBytes({required String maximum, required String used});

  /// No description provided for @postMarkdownInvalid.
  ///
  /// In en, this message translates to:
  /// **'Enter a Markdown body up to 16,384 bytes.'**
  String get postMarkdownInvalid;

  /// No description provided for @postMarkdownTooLong.
  ///
  /// In en, this message translates to:
  /// **'The Markdown body exceeds 16,384 bytes.'**
  String get postMarkdownTooLong;

  /// No description provided for @postMarkdownLinkFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not open the link.'**
  String get postMarkdownLinkFailed;

  /// No description provided for @profilePinLabel.
  ///
  /// In en, this message translates to:
  /// **'Pinned to profile'**
  String get profilePinLabel;

  /// No description provided for @profilePinSet.
  ///
  /// In en, this message translates to:
  /// **'Pin to profile'**
  String get profilePinSet;

  /// No description provided for @profilePinClear.
  ///
  /// In en, this message translates to:
  /// **'Unpin from profile'**
  String get profilePinClear;

  /// No description provided for @draftTitle.
  ///
  /// In en, this message translates to:
  /// **'Cloud drafts'**
  String get draftTitle;

  /// No description provided for @draftBlank.
  ///
  /// In en, this message translates to:
  /// **'Blank draft'**
  String get draftBlank;

  /// No description provided for @draftEmpty.
  ///
  /// In en, this message translates to:
  /// **'No cloud drafts'**
  String get draftEmpty;

  /// No description provided for @draftMore.
  ///
  /// In en, this message translates to:
  /// **'Load more drafts'**
  String get draftMore;

  /// No description provided for @draftRefresh.
  ///
  /// In en, this message translates to:
  /// **'Refresh drafts'**
  String get draftRefresh;

  /// No description provided for @draftSave.
  ///
  /// In en, this message translates to:
  /// **'Save cloud draft'**
  String get draftSave;

  /// No description provided for @draftSaved.
  ///
  /// In en, this message translates to:
  /// **'Draft saved'**
  String get draftSaved;

  /// No description provided for @draftDelete.
  ///
  /// In en, this message translates to:
  /// **'Delete draft'**
  String get draftDelete;

  /// No description provided for @draftConfirmDelete.
  ///
  /// In en, this message translates to:
  /// **'Delete this draft and cancel any scheduled publication?'**
  String get draftConfirmDelete;

  /// No description provided for @draftSchedule.
  ///
  /// In en, this message translates to:
  /// **'Schedule post'**
  String get draftSchedule;

  /// No description provided for @draftUnschedule.
  ///
  /// In en, this message translates to:
  /// **'Cancel schedule'**
  String get draftUnschedule;

  /// No description provided for @draftPublish.
  ///
  /// In en, this message translates to:
  /// **'Publish draft now'**
  String get draftPublish;

  /// No description provided for @draftOpenPost.
  ///
  /// In en, this message translates to:
  /// **'View published post'**
  String get draftOpenPost;

  /// No description provided for @draftStatusDraft.
  ///
  /// In en, this message translates to:
  /// **'Draft'**
  String get draftStatusDraft;

  /// No description provided for @draftStatusScheduled.
  ///
  /// In en, this message translates to:
  /// **'Scheduled'**
  String get draftStatusScheduled;

  /// No description provided for @draftStatusFailed.
  ///
  /// In en, this message translates to:
  /// **'Publication failed'**
  String get draftStatusFailed;

  /// No description provided for @draftStatusPublished.
  ///
  /// In en, this message translates to:
  /// **'Published'**
  String get draftStatusPublished;

  /// No description provided for @draftErrorPermissionDenied.
  ///
  /// In en, this message translates to:
  /// **'Account or group permission denied'**
  String get draftErrorPermissionDenied;

  /// No description provided for @draftErrorContentUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Content, attachments, or poll unavailable'**
  String get draftErrorContentUnavailable;

  /// No description provided for @draftConfirmSave.
  ///
  /// In en, this message translates to:
  /// **'Saving clears the current scheduled publication.'**
  String get draftConfirmSave;

  /// No description provided for @draftConfirmSchedule.
  ///
  /// In en, this message translates to:
  /// **'Schedule this draft to publish on {date}.'**
  String draftConfirmSchedule({required String date});

  /// No description provided for @draftConfirmPublish.
  ///
  /// In en, this message translates to:
  /// **'Publish this draft as a post now.'**
  String get draftConfirmPublish;

  /// No description provided for @draftInvalid.
  ///
  /// In en, this message translates to:
  /// **'Check the content and location lengths, Markdown body, and poll options.'**
  String get draftInvalid;

  /// No description provided for @draftNotPublishable.
  ///
  /// In en, this message translates to:
  /// **'Add publishable content and check the poll deadline.'**
  String get draftNotPublishable;

  /// No description provided for @draftFutureDate.
  ///
  /// In en, this message translates to:
  /// **'Choose a future publication time.'**
  String get draftFutureDate;

  /// No description provided for @draftBeforePoll.
  ///
  /// In en, this message translates to:
  /// **'The posting time must precede the poll deadline.'**
  String get draftBeforePoll;

  /// No description provided for @draftAttachment.
  ///
  /// In en, this message translates to:
  /// **'Uploaded attachment {id}'**
  String draftAttachment({required String id});

  /// No description provided for @pollAttach.
  ///
  /// In en, this message translates to:
  /// **'Add poll'**
  String get pollAttach;

  /// No description provided for @pollLoading.
  ///
  /// In en, this message translates to:
  /// **'Loading poll…'**
  String get pollLoading;

  /// No description provided for @pollOption.
  ///
  /// In en, this message translates to:
  /// **'Option {number}'**
  String pollOption({required String number});

  /// No description provided for @pollAddOption.
  ///
  /// In en, this message translates to:
  /// **'Add option'**
  String get pollAddOption;

  /// No description provided for @pollRemoveLastOption.
  ///
  /// In en, this message translates to:
  /// **'Remove last option'**
  String get pollRemoveLastOption;

  /// No description provided for @pollMultiple.
  ///
  /// In en, this message translates to:
  /// **'Allow multiple choices'**
  String get pollMultiple;

  /// No description provided for @pollInvalidOptions.
  ///
  /// In en, this message translates to:
  /// **'Enter 2–6 distinct options, up to 240 bytes each.'**
  String get pollInvalidOptions;

  /// No description provided for @pollInvalidDeadline.
  ///
  /// In en, this message translates to:
  /// **'Choose a future closing time.'**
  String get pollInvalidDeadline;

  /// No description provided for @pollClosesAt.
  ///
  /// In en, this message translates to:
  /// **'Closes {date}'**
  String pollClosesAt({required String date});

  /// No description provided for @pollClosedAt.
  ///
  /// In en, this message translates to:
  /// **'Closed {date}'**
  String pollClosedAt({required String date});

  /// No description provided for @pollBallots.
  ///
  /// In en, this message translates to:
  /// **'{count} ballots'**
  String pollBallots({required String count});

  /// No description provided for @pollOptionResults.
  ///
  /// In en, this message translates to:
  /// **'{count} votes · {percent}'**
  String pollOptionResults({required String count, required String percent});

  /// No description provided for @pollSingleChoice.
  ///
  /// In en, this message translates to:
  /// **'Single choice'**
  String get pollSingleChoice;

  /// No description provided for @pollMultipleChoice.
  ///
  /// In en, this message translates to:
  /// **'Multiple choices'**
  String get pollMultipleChoice;

  /// No description provided for @pollYourChoice.
  ///
  /// In en, this message translates to:
  /// **'Your choice'**
  String get pollYourChoice;

  /// No description provided for @pollVote.
  ///
  /// In en, this message translates to:
  /// **'Submit vote'**
  String get pollVote;

  /// No description provided for @pollVoteConflict.
  ///
  /// In en, this message translates to:
  /// **'This poll is closed or you have already voted.'**
  String get pollVoteConflict;

  /// No description provided for @moderationAppealsStatusAll.
  ///
  /// In en, this message translates to:
  /// **'All appeals'**
  String get moderationAppealsStatusAll;

  /// No description provided for @moderationAppealsStatusPending.
  ///
  /// In en, this message translates to:
  /// **'Pending'**
  String get moderationAppealsStatusPending;

  /// No description provided for @moderationAppealsStatusApproved.
  ///
  /// In en, this message translates to:
  /// **'Approved'**
  String get moderationAppealsStatusApproved;

  /// No description provided for @moderationAppealsStatusRejected.
  ///
  /// In en, this message translates to:
  /// **'Rejected'**
  String get moderationAppealsStatusRejected;

  /// No description provided for @moderationAppealsHandled.
  ///
  /// In en, this message translates to:
  /// **'This appeal has already been handled. The list was refreshed.'**
  String get moderationAppealsHandled;

  /// No description provided for @moderationAppealsReplyTooLong.
  ///
  /// In en, this message translates to:
  /// **'Replies must be at most 2,000 bytes.'**
  String get moderationAppealsReplyTooLong;

  /// No description provided for @moderationAppealsLoadMore.
  ///
  /// In en, this message translates to:
  /// **'Load more appeals'**
  String get moderationAppealsLoadMore;

  /// No description provided for @accountStatementsAppealPending.
  ///
  /// In en, this message translates to:
  /// **'An appeal is already pending.'**
  String get accountStatementsAppealPending;

  /// No description provided for @accountStatementsLoadMore.
  ///
  /// In en, this message translates to:
  /// **'Load more statements'**
  String get accountStatementsLoadMore;

  /// No description provided for @accountStatementsAppealTooLong.
  ///
  /// In en, this message translates to:
  /// **'Appeal text must be at most 2,000 bytes'**
  String get accountStatementsAppealTooLong;

  /// No description provided for @accountStatementsActions.
  ///
  /// In en, this message translates to:
  /// **'Statement actions'**
  String get accountStatementsActions;

  /// No description provided for @accountStatementsMarkRead.
  ///
  /// In en, this message translates to:
  /// **'Mark as read'**
  String get accountStatementsMarkRead;

  /// No description provided for @accountStatementsMarkUnread.
  ///
  /// In en, this message translates to:
  /// **'Mark as unread'**
  String get accountStatementsMarkUnread;

  /// No description provided for @accountStatementsResolve.
  ///
  /// In en, this message translates to:
  /// **'Resolve'**
  String get accountStatementsResolve;

  /// No description provided for @accountStatementsDismiss.
  ///
  /// In en, this message translates to:
  /// **'Dismiss'**
  String get accountStatementsDismiss;

  /// No description provided for @accountStatementsStatusAll.
  ///
  /// In en, this message translates to:
  /// **'All statuses'**
  String get accountStatementsStatusAll;

  /// No description provided for @accountStatementsStatusUnread.
  ///
  /// In en, this message translates to:
  /// **'Unread'**
  String get accountStatementsStatusUnread;

  /// No description provided for @accountStatementsStatusRead.
  ///
  /// In en, this message translates to:
  /// **'Read'**
  String get accountStatementsStatusRead;

  /// No description provided for @accountStatementsStatusResolved.
  ///
  /// In en, this message translates to:
  /// **'Resolved'**
  String get accountStatementsStatusResolved;

  /// No description provided for @accountStatementsStatusDismissed.
  ///
  /// In en, this message translates to:
  /// **'Dismissed'**
  String get accountStatementsStatusDismissed;

  /// No description provided for @accountStatementsStatusAppealed.
  ///
  /// In en, this message translates to:
  /// **'Appealed'**
  String get accountStatementsStatusAppealed;

  /// No description provided for @accountStatementsTypeAll.
  ///
  /// In en, this message translates to:
  /// **'All types'**
  String get accountStatementsTypeAll;

  /// No description provided for @accountStatementsTypeInfo.
  ///
  /// In en, this message translates to:
  /// **'Information'**
  String get accountStatementsTypeInfo;

  /// No description provided for @accountStatementsTypeWarning.
  ///
  /// In en, this message translates to:
  /// **'Warning'**
  String get accountStatementsTypeWarning;

  /// No description provided for @accountStatementsTypeStrike.
  ///
  /// In en, this message translates to:
  /// **'Strike'**
  String get accountStatementsTypeStrike;

  /// No description provided for @accountStatementsTypeSuspension.
  ///
  /// In en, this message translates to:
  /// **'Suspension'**
  String get accountStatementsTypeSuspension;

  /// No description provided for @searchGlobal.
  ///
  /// In en, this message translates to:
  /// **'Search all'**
  String get searchGlobal;

  /// No description provided for @searchSessionChanged.
  ///
  /// In en, this message translates to:
  /// **'Your session changed. Go back to start a new search.'**
  String get searchSessionChanged;

  /// No description provided for @searchPosts.
  ///
  /// In en, this message translates to:
  /// **'Posts'**
  String get searchPosts;

  /// No description provided for @searchUsers.
  ///
  /// In en, this message translates to:
  /// **'Users'**
  String get searchUsers;

  /// No description provided for @searchRecommendedUsers.
  ///
  /// In en, this message translates to:
  /// **'Recommended users'**
  String get searchRecommendedUsers;

  /// No description provided for @searchNoRecommendations.
  ///
  /// In en, this message translates to:
  /// **'No recommendations right now'**
  String get searchNoRecommendations;

  /// No description provided for @searchNoUsers.
  ///
  /// In en, this message translates to:
  /// **'No matching users'**
  String get searchNoUsers;

  /// No description provided for @searchLoadMoreUsers.
  ///
  /// In en, this message translates to:
  /// **'Load more users'**
  String get searchLoadMoreUsers;

  /// No description provided for @searchRecent.
  ///
  /// In en, this message translates to:
  /// **'Recent searches'**
  String get searchRecent;

  /// No description provided for @searchClearRecent.
  ///
  /// In en, this message translates to:
  /// **'Clear'**
  String get searchClearRecent;

  /// No description provided for @searchClearQuery.
  ///
  /// In en, this message translates to:
  /// **'Clear search query'**
  String get searchClearQuery;

  /// No description provided for @accountViewProfile.
  ///
  /// In en, this message translates to:
  /// **'View profile'**
  String get accountViewProfile;

  /// No description provided for @accountShortcuts.
  ///
  /// In en, this message translates to:
  /// **'Shortcuts'**
  String get accountShortcuts;

  /// No description provided for @accountShortcutPosts.
  ///
  /// In en, this message translates to:
  /// **'Posts'**
  String get accountShortcutPosts;

  /// No description provided for @accountShortcutLikes.
  ///
  /// In en, this message translates to:
  /// **'Likes'**
  String get accountShortcutLikes;

  /// No description provided for @accountShortcutBookmarks.
  ///
  /// In en, this message translates to:
  /// **'Bookmarks'**
  String get accountShortcutBookmarks;

  /// No description provided for @accountShortcutGroups.
  ///
  /// In en, this message translates to:
  /// **'Groups'**
  String get accountShortcutGroups;

  /// No description provided for @accountShortcutWriting.
  ///
  /// In en, this message translates to:
  /// **'AI Writing'**
  String get accountShortcutWriting;

  /// No description provided for @accountShortcutKnowledge.
  ///
  /// In en, this message translates to:
  /// **'AI Knowledge'**
  String get accountShortcutKnowledge;

  /// No description provided for @accountShortcutAnalytics.
  ///
  /// In en, this message translates to:
  /// **'Analytics'**
  String get accountShortcutAnalytics;

  /// No description provided for @accountShortcutModeration.
  ///
  /// In en, this message translates to:
  /// **'Moderation'**
  String get accountShortcutModeration;

  /// No description provided for @appearancePreviewTitle.
  ///
  /// In en, this message translates to:
  /// **'Live Preview'**
  String get appearancePreviewTitle;

  /// No description provided for @appearancePreviewSampleName.
  ///
  /// In en, this message translates to:
  /// **'Mikan'**
  String get appearancePreviewSampleName;

  /// No description provided for @appearancePreviewSampleMsg.
  ///
  /// In en, this message translates to:
  /// **'Tap a color swatch below to preview live'**
  String get appearancePreviewSampleMsg;

  /// No description provided for @appearanceStudioEngineImpeller.
  ///
  /// In en, this message translates to:
  /// **'Impeller Optical Shader'**
  String get appearanceStudioEngineImpeller;

  /// No description provided for @appearanceStudioBadge.
  ///
  /// In en, this message translates to:
  /// **'Glass'**
  String get appearanceStudioBadge;

  /// No description provided for @appearanceStudioTabOptics.
  ///
  /// In en, this message translates to:
  /// **'Optics'**
  String get appearanceStudioTabOptics;

  /// No description provided for @appearanceStudioTabPhysics.
  ///
  /// In en, this message translates to:
  /// **'Physics'**
  String get appearanceStudioTabPhysics;

  /// No description provided for @appearanceStudioClearAction.
  ///
  /// In en, this message translates to:
  /// **'Clear Glass'**
  String get appearanceStudioClearAction;

  /// No description provided for @appearanceStudioTintedAction.
  ///
  /// In en, this message translates to:
  /// **'Tinted Glass'**
  String get appearanceStudioTintedAction;

  /// No description provided for @appearanceStudioSlideLabel.
  ///
  /// In en, this message translates to:
  /// **'Slide to preview confirm'**
  String get appearanceStudioSlideLabel;

  /// No description provided for @appearanceStudioSlideSuccess.
  ///
  /// In en, this message translates to:
  /// **'Confirmed'**
  String get appearanceStudioSlideSuccess;

  /// No description provided for @appearanceMotionFeelTitle.
  ///
  /// In en, this message translates to:
  /// **'Motion feel curve'**
  String get appearanceMotionFeelTitle;

  /// No description provided for @appearanceMotionFeelDesc.
  ///
  /// In en, this message translates to:
  /// **'Globally tune spring physics across sliding controls, rolling counters, table guidance, and disclosures.'**
  String get appearanceMotionFeelDesc;

  /// No description provided for @appearanceMotionFeelCrisp.
  ///
  /// In en, this message translates to:
  /// **'Crisp & direct'**
  String get appearanceMotionFeelCrisp;

  /// No description provided for @appearanceMotionFeelCrispTag.
  ///
  /// In en, this message translates to:
  /// **'High damping'**
  String get appearanceMotionFeelCrispTag;

  /// No description provided for @appearanceMotionFeelCrispDesc.
  ///
  /// In en, this message translates to:
  /// **'Fast launch with zero settle tail — tuned like Linear and Vercel tools.'**
  String get appearanceMotionFeelCrispDesc;

  /// No description provided for @appearanceMotionFeelSilky.
  ///
  /// In en, this message translates to:
  /// **'Silky & fluid'**
  String get appearanceMotionFeelSilky;

  /// No description provided for @appearanceMotionFeelSilkyTag.
  ///
  /// In en, this message translates to:
  /// **'Default'**
  String get appearanceMotionFeelSilkyTag;

  /// No description provided for @appearanceMotionFeelSilkyDesc.
  ///
  /// In en, this message translates to:
  /// **'Immediate response with a smooth deceleration — inspired by Family and Apple.'**
  String get appearanceMotionFeelSilkyDesc;

  /// No description provided for @appearanceMotionFeelSpringy.
  ///
  /// In en, this message translates to:
  /// **'Lively tactile'**
  String get appearanceMotionFeelSpringy;

  /// No description provided for @appearanceMotionFeelSpringyTag.
  ///
  /// In en, this message translates to:
  /// **'Subtle bounce'**
  String get appearanceMotionFeelSpringyTag;

  /// No description provided for @appearanceMotionFeelSpringyDesc.
  ///
  /// In en, this message translates to:
  /// **'Restrained ~3% tactile settle that feels responsive during rapid reversals.'**
  String get appearanceMotionFeelSpringyDesc;

  /// No description provided for @appearanceMotionFeelTryHint.
  ///
  /// In en, this message translates to:
  /// **'Live check: tap tabs below to feel the active global spring curve'**
  String get appearanceMotionFeelTryHint;

  /// No description provided for @appearanceMotionFeelSample1.
  ///
  /// In en, this message translates to:
  /// **'Writing'**
  String get appearanceMotionFeelSample1;

  /// No description provided for @appearanceMotionFeelSample2.
  ///
  /// In en, this message translates to:
  /// **'Own Key'**
  String get appearanceMotionFeelSample2;

  /// No description provided for @appearanceMotionFeelSample3.
  ///
  /// In en, this message translates to:
  /// **'Self-host'**
  String get appearanceMotionFeelSample3;

  /// No description provided for @proPricingTitle.
  ///
  /// In en, this message translates to:
  /// **'Plans for AI writing & resources'**
  String get proPricingTitle;

  /// No description provided for @proPricingSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Core writing and community tools are free to use. Connect your own API key for higher volume with zero platform markup.'**
  String get proPricingSubtitle;

  /// No description provided for @proPricingModePersonal.
  ///
  /// In en, this message translates to:
  /// **'Personal'**
  String get proPricingModePersonal;

  /// No description provided for @proPricingModeSelfHost.
  ///
  /// In en, this message translates to:
  /// **'Self-hosted'**
  String get proPricingModeSelfHost;

  /// No description provided for @proPricingMotionLink.
  ///
  /// In en, this message translates to:
  /// **'Adjust global motion feel'**
  String get proPricingMotionLink;

  /// No description provided for @proPricingFreeName.
  ///
  /// In en, this message translates to:
  /// **'Free'**
  String get proPricingFreeName;

  /// No description provided for @proPricingFreeTagline.
  ///
  /// In en, this message translates to:
  /// **'For daily posts, community reading, and light writing.'**
  String get proPricingFreeTagline;

  /// No description provided for @proPricingFreePrice.
  ///
  /// In en, this message translates to:
  /// **'\$0'**
  String get proPricingFreePrice;

  /// No description provided for @proPricingFreeNote.
  ///
  /// In en, this message translates to:
  /// **'Includes shared AI quota window, ready right away'**
  String get proPricingFreeNote;

  /// No description provided for @proPricingFreeCta.
  ///
  /// In en, this message translates to:
  /// **'Open AI Writing'**
  String get proPricingFreeCta;

  /// No description provided for @proPricingFreeF0.
  ///
  /// In en, this message translates to:
  /// **'Shared AI writing quota (draft, polish, tag suggestions, discussion summary)'**
  String get proPricingFreeF0;

  /// No description provided for @proPricingFreeF1.
  ///
  /// In en, this message translates to:
  /// **'AI knowledge Q&A with streaming multi-turn draft history'**
  String get proPricingFreeF1;

  /// No description provided for @proPricingFreeF2.
  ///
  /// In en, this message translates to:
  /// **'Full community posts, groups, and direct messaging'**
  String get proPricingFreeF2;

  /// No description provided for @proPricingFreeF3.
  ///
  /// In en, this message translates to:
  /// **'Standard media uploads and paginated conversation history'**
  String get proPricingFreeF3;

  /// No description provided for @proPricingFreeF4.
  ///
  /// In en, this message translates to:
  /// **'Export your posts and bookmarks anytime (JSON / Markdown)'**
  String get proPricingFreeF4;

  /// No description provided for @proPricingByokName.
  ///
  /// In en, this message translates to:
  /// **'Own Key'**
  String get proPricingByokName;

  /// No description provided for @proPricingByokBadge.
  ///
  /// In en, this message translates to:
  /// **'Recommended'**
  String get proPricingByokBadge;

  /// No description provided for @proPricingByokTagline.
  ///
  /// In en, this message translates to:
  /// **'For regular writers connecting their own model provider.'**
  String get proPricingByokTagline;

  /// No description provided for @proPricingByokPrice.
  ///
  /// In en, this message translates to:
  /// **'\$0'**
  String get proPricingByokPrice;

  /// No description provided for @proPricingByokUnit.
  ///
  /// In en, this message translates to:
  /// **'platform fee'**
  String get proPricingByokUnit;

  /// No description provided for @proPricingByokNote.
  ///
  /// In en, this message translates to:
  /// **'Pay your provider directly, zero markup'**
  String get proPricingByokNote;

  /// No description provided for @proPricingByokCta.
  ///
  /// In en, this message translates to:
  /// **'Configure AI Provider'**
  String get proPricingByokCta;

  /// No description provided for @proPricingByokInherit.
  ///
  /// In en, this message translates to:
  /// **'Everything in Free, plus:'**
  String get proPricingByokInherit;

  /// No description provided for @proPricingByokF0.
  ///
  /// In en, this message translates to:
  /// **'Quota and rate limits depend on your own provider, not the shared window'**
  String get proPricingByokF0;

  /// No description provided for @proPricingByokF1.
  ///
  /// In en, this message translates to:
  /// **'Built-in presets for DeepSeek, SiliconFlow, OpenRouter, Gemini, Ollama, OpenAI'**
  String get proPricingByokF1;

  /// No description provided for @proPricingByokF2.
  ///
  /// In en, this message translates to:
  /// **'Works with any custom OpenAI-compatible endpoint and model name'**
  String get proPricingByokF2;

  /// No description provided for @proPricingByokF3.
  ///
  /// In en, this message translates to:
  /// **'API key encrypted on the server; verify connection or remove anytime'**
  String get proPricingByokF3;

  /// No description provided for @proPricingByokF4.
  ///
  /// In en, this message translates to:
  /// **'Drafts remain private for your review and are never auto-published'**
  String get proPricingByokF4;

  /// No description provided for @proPricingProName.
  ///
  /// In en, this message translates to:
  /// **'Pro Managed'**
  String get proPricingProName;

  /// No description provided for @proPricingProBadge.
  ///
  /// In en, this message translates to:
  /// **'Planned'**
  String get proPricingProBadge;

  /// No description provided for @proPricingProTagline.
  ///
  /// In en, this message translates to:
  /// **'For long-term writers who prefer managed quota without API keys.'**
  String get proPricingProTagline;

  /// No description provided for @proPricingProPrice.
  ///
  /// In en, this message translates to:
  /// **'Coming soon'**
  String get proPricingProPrice;

  /// No description provided for @proPricingProNote.
  ///
  /// In en, this message translates to:
  /// **'Online billing is not live yet — no charges apply'**
  String get proPricingProNote;

  /// No description provided for @proPricingProCta.
  ///
  /// In en, this message translates to:
  /// **'View live usage below'**
  String get proPricingProCta;

  /// No description provided for @proPricingProInherit.
  ///
  /// In en, this message translates to:
  /// **'Everything in Free, plus:'**
  String get proPricingProInherit;

  /// No description provided for @proPricingProF0.
  ///
  /// In en, this message translates to:
  /// **'Higher managed AI writing and sentiment analysis quota window'**
  String get proPricingProF0;

  /// No description provided for @proPricingProF1.
  ///
  /// In en, this message translates to:
  /// **'No API key setup — use site-managed inference nodes directly'**
  String get proPricingProF1;

  /// No description provided for @proPricingProF2.
  ///
  /// In en, this message translates to:
  /// **'Higher media upload allowance and extended history retention'**
  String get proPricingProF2;

  /// No description provided for @proPricingProF3.
  ///
  /// In en, this message translates to:
  /// **'Detailed resource statements and historical quota logs'**
  String get proPricingProF3;

  /// No description provided for @proPricingProF4.
  ///
  /// In en, this message translates to:
  /// **'Use Own Key today with zero waiting while Pro is prepared'**
  String get proPricingProF4;

  /// No description provided for @proPricingSelfSoloName.
  ///
  /// In en, this message translates to:
  /// **'Personal Self-Host'**
  String get proPricingSelfSoloName;

  /// No description provided for @proPricingSelfSoloBadge.
  ///
  /// In en, this message translates to:
  /// **'Open source'**
  String get proPricingSelfSoloBadge;

  /// No description provided for @proPricingSelfSoloTagline.
  ///
  /// In en, this message translates to:
  /// **'Keep your writing, database, and local models on your own hardware.'**
  String get proPricingSelfSoloTagline;

  /// No description provided for @proPricingSelfSoloPrice.
  ///
  /// In en, this message translates to:
  /// **'\$0'**
  String get proPricingSelfSoloPrice;

  /// No description provided for @proPricingSelfSoloNote.
  ///
  /// In en, this message translates to:
  /// **'Run via Docker Compose or source directly from the repository'**
  String get proPricingSelfSoloNote;

  /// No description provided for @proPricingSelfSoloCta.
  ///
  /// In en, this message translates to:
  /// **'Open AI Provider settings'**
  String get proPricingSelfSoloCta;

  /// No description provided for @proPricingSelfSoloF0.
  ///
  /// In en, this message translates to:
  /// **'Connect local Ollama models or any OpenAI-compatible endpoint out of the box'**
  String get proPricingSelfSoloF0;

  /// No description provided for @proPricingSelfSoloF1.
  ///
  /// In en, this message translates to:
  /// **'Hot-swap writing, knowledge, and moderation models via AI_MODEL_CONFIG_FILE'**
  String get proPricingSelfSoloF1;

  /// No description provided for @proPricingSelfSoloF2.
  ///
  /// In en, this message translates to:
  /// **'Supports SQLite, Oracle, and local storage paths'**
  String get proPricingSelfSoloF2;

  /// No description provided for @proPricingSelfSoloF3.
  ///
  /// In en, this message translates to:
  /// **'Zero third-party tracking; full ownership of posts and drafts'**
  String get proPricingSelfSoloF3;

  /// No description provided for @proPricingSelfTeamName.
  ///
  /// In en, this message translates to:
  /// **'Group / Community Instance'**
  String get proPricingSelfTeamName;

  /// No description provided for @proPricingSelfTeamBadge.
  ///
  /// In en, this message translates to:
  /// **'Multi-backend'**
  String get proPricingSelfTeamBadge;

  /// No description provided for @proPricingSelfTeamTagline.
  ///
  /// In en, this message translates to:
  /// **'For independent communities, classes, or small teams hosting their own space.'**
  String get proPricingSelfTeamTagline;

  /// No description provided for @proPricingSelfTeamPrice.
  ///
  /// In en, this message translates to:
  /// **'Free & open'**
  String get proPricingSelfTeamPrice;

  /// No description provided for @proPricingSelfTeamNote.
  ///
  /// In en, this message translates to:
  /// **'Choose from Nuxt, Go, or Rust contract-aligned backends'**
  String get proPricingSelfTeamNote;

  /// No description provided for @proPricingSelfTeamCta.
  ///
  /// In en, this message translates to:
  /// **'Open account settings'**
  String get proPricingSelfTeamCta;

  /// No description provided for @proPricingSelfTeamInherit.
  ///
  /// In en, this message translates to:
  /// **'Everything in Personal Self-Host, plus:'**
  String get proPricingSelfTeamInherit;

  /// No description provided for @proPricingSelfTeamF0.
  ///
  /// In en, this message translates to:
  /// **'Three backends share one OpenAPI v2 contract for smooth migration'**
  String get proPricingSelfTeamF0;

  /// No description provided for @proPricingSelfTeamF1.
  ///
  /// In en, this message translates to:
  /// **'Configure custom shared AI quota windows and rate limits per instance'**
  String get proPricingSelfTeamF1;

  /// No description provided for @proPricingSelfTeamF2.
  ///
  /// In en, this message translates to:
  /// **'Controlled AI skill publishing and community moderation console'**
  String get proPricingSelfTeamF2;

  /// No description provided for @proPricingSelfTeamF3.
  ///
  /// In en, this message translates to:
  /// **'Works with Web, Android, and Windows desktop clients'**
  String get proPricingSelfTeamF3;

  /// No description provided for @proPricingUsageTitle.
  ///
  /// In en, this message translates to:
  /// **'Live account usage'**
  String get proPricingUsageTitle;

  /// No description provided for @proPricingUsageSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Read directly from your account usage endpoint so you can decide based on real numbers.'**
  String get proPricingUsageSubtitle;

  /// No description provided for @proPricingUsageRefresh.
  ///
  /// In en, this message translates to:
  /// **'Refresh usage'**
  String get proPricingUsageRefresh;

  /// No description provided for @proPricingUsageRefreshing.
  ///
  /// In en, this message translates to:
  /// **'Syncing…'**
  String get proPricingUsageRefreshing;

  /// No description provided for @proPricingUsageRefreshed.
  ///
  /// In en, this message translates to:
  /// **'Up to date'**
  String get proPricingUsageRefreshed;

  /// No description provided for @proPricingUsageExportTitle.
  ///
  /// In en, this message translates to:
  /// **'Export personal data'**
  String get proPricingUsageExportTitle;

  /// No description provided for @proPricingUsageExportDesc.
  ///
  /// In en, this message translates to:
  /// **'Download your posts and visible bookmark references anytime — no paid plan required.'**
  String get proPricingUsageExportDesc;

  /// No description provided for @proPricingUsageExportJson.
  ///
  /// In en, this message translates to:
  /// **'Export JSON'**
  String get proPricingUsageExportJson;

  /// No description provided for @proPricingUsageExportMd.
  ///
  /// In en, this message translates to:
  /// **'Export Markdown'**
  String get proPricingUsageExportMd;

  /// No description provided for @proPricingUsageExporting.
  ///
  /// In en, this message translates to:
  /// **'Preparing…'**
  String get proPricingUsageExporting;

  /// No description provided for @proPricingUsageExported.
  ///
  /// In en, this message translates to:
  /// **'Download started'**
  String get proPricingUsageExported;

  /// No description provided for @proPricingUsageQuotaUnit.
  ///
  /// In en, this message translates to:
  /// **'units'**
  String get proPricingUsageQuotaUnit;

  /// No description provided for @proPricingUsageQuotaWindow.
  ///
  /// In en, this message translates to:
  /// **'Resets every {seconds} s'**
  String proPricingUsageQuotaWindow({required String seconds});

  /// No description provided for @proPricingUsageMediaFiles.
  ///
  /// In en, this message translates to:
  /// **'{files} files'**
  String proPricingUsageMediaFiles({required String files});

  /// No description provided for @proPricingUsageConversationsUnit.
  ///
  /// In en, this message translates to:
  /// **'threads'**
  String get proPricingUsageConversationsUnit;

  /// No description provided for @proPricingUsageLoginHint.
  ///
  /// In en, this message translates to:
  /// **'Sign in to view your live AI quota window and export personal data here.'**
  String get proPricingUsageLoginHint;

  /// No description provided for @proPricingCompareTitle.
  ///
  /// In en, this message translates to:
  /// **'Full capability comparison'**
  String get proPricingCompareTitle;

  /// No description provided for @proPricingCompareSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Tap any plan column header to lock focus across rows. Every entry reflects current live behavior.'**
  String get proPricingCompareSubtitle;

  /// No description provided for @proPricingCompareFeatureCol.
  ///
  /// In en, this message translates to:
  /// **'Capability'**
  String get proPricingCompareFeatureCol;

  /// No description provided for @proPricingCompareColFree.
  ///
  /// In en, this message translates to:
  /// **'Free'**
  String get proPricingCompareColFree;

  /// No description provided for @proPricingCompareColByok.
  ///
  /// In en, this message translates to:
  /// **'Own Key (BYOK)'**
  String get proPricingCompareColByok;

  /// No description provided for @proPricingCompareColPro.
  ///
  /// In en, this message translates to:
  /// **'Pro (Planned)'**
  String get proPricingCompareColPro;

  /// No description provided for @proPricingCompareGWriting.
  ///
  /// In en, this message translates to:
  /// **'AI writing & knowledge'**
  String get proPricingCompareGWriting;

  /// No description provided for @proPricingCompareW0.
  ///
  /// In en, this message translates to:
  /// **'Writing modes (draft / polish / tags / summary)'**
  String get proPricingCompareW0;

  /// No description provided for @proPricingCompareW1.
  ///
  /// In en, this message translates to:
  /// **'Streaming generation & multi-turn draft recovery'**
  String get proPricingCompareW1;

  /// No description provided for @proPricingCompareW2.
  ///
  /// In en, this message translates to:
  /// **'AI knowledge Q&A'**
  String get proPricingCompareW2;

  /// No description provided for @proPricingCompareGQuota.
  ///
  /// In en, this message translates to:
  /// **'Quota & model providers'**
  String get proPricingCompareGQuota;

  /// No description provided for @proPricingCompareQ0.
  ///
  /// In en, this message translates to:
  /// **'Available request allowance'**
  String get proPricingCompareQ0;

  /// No description provided for @proPricingCompareQ0Free.
  ///
  /// In en, this message translates to:
  /// **'Shared rolling window'**
  String get proPricingCompareQ0Free;

  /// No description provided for @proPricingCompareQ0Byok.
  ///
  /// In en, this message translates to:
  /// **'Set by your provider'**
  String get proPricingCompareQ0Byok;

  /// No description provided for @proPricingCompareQ0Pro.
  ///
  /// In en, this message translates to:
  /// **'Higher managed window (planned)'**
  String get proPricingCompareQ0Pro;

  /// No description provided for @proPricingCompareQ1.
  ///
  /// In en, this message translates to:
  /// **'Custom endpoints & local Ollama'**
  String get proPricingCompareQ1;

  /// No description provided for @proPricingCompareQ1Byok.
  ///
  /// In en, this message translates to:
  /// **'7 presets + custom URL'**
  String get proPricingCompareQ1Byok;

  /// No description provided for @proPricingCompareQ1Pro.
  ///
  /// In en, this message translates to:
  /// **'Managed + custom'**
  String get proPricingCompareQ1Pro;

  /// No description provided for @proPricingCompareQ2.
  ///
  /// In en, this message translates to:
  /// **'Platform fee'**
  String get proPricingCompareQ2;

  /// No description provided for @proPricingCompareQ2Byok.
  ///
  /// In en, this message translates to:
  /// **'\$0 (zero markup)'**
  String get proPricingCompareQ2Byok;

  /// No description provided for @proPricingCompareQ2Pro.
  ///
  /// In en, this message translates to:
  /// **'Not yet open for billing'**
  String get proPricingCompareQ2Pro;

  /// No description provided for @proPricingCompareGPrivacy.
  ///
  /// In en, this message translates to:
  /// **'Data ownership & privacy'**
  String get proPricingCompareGPrivacy;

  /// No description provided for @proPricingCompareP0.
  ///
  /// In en, this message translates to:
  /// **'Export personal data (JSON / Markdown)'**
  String get proPricingCompareP0;

  /// No description provided for @proPricingCompareP0Val.
  ///
  /// In en, this message translates to:
  /// **'Anytime'**
  String get proPricingCompareP0Val;

  /// No description provided for @proPricingCompareP1.
  ///
  /// In en, this message translates to:
  /// **'Server-side encrypted personal API key'**
  String get proPricingCompareP1;

  /// No description provided for @proPricingCompareP1Val.
  ///
  /// In en, this message translates to:
  /// **'Encrypted, removable anytime'**
  String get proPricingCompareP1Val;

  /// No description provided for @proPricingCompareP2.
  ///
  /// In en, this message translates to:
  /// **'Auto-publishing writing drafts'**
  String get proPricingCompareP2;

  /// No description provided for @proPricingCompareP2Val.
  ///
  /// In en, this message translates to:
  /// **'Never (private review only)'**
  String get proPricingCompareP2Val;

  /// No description provided for @proPricingCompareYes.
  ///
  /// In en, this message translates to:
  /// **'Included'**
  String get proPricingCompareYes;

  /// No description provided for @proPricingFaqTitle.
  ///
  /// In en, this message translates to:
  /// **'Common questions'**
  String get proPricingFaqTitle;

  /// No description provided for @proPricingFaqQ0.
  ///
  /// In en, this message translates to:
  /// **'Does connecting my own API key incur platform markup or plaintext storage?'**
  String get proPricingFaqQ0;

  /// No description provided for @proPricingFaqA0.
  ///
  /// In en, this message translates to:
  /// **'No markup and zero cut. Keys added in AI Provider settings are encrypted on the server, used solely to forward your own writing and Q&A requests, and can be tested or removed at any time.'**
  String get proPricingFaqA0;

  /// No description provided for @proPricingFaqQ1.
  ///
  /// In en, this message translates to:
  /// **'What happens when the shared Free quota window runs out?'**
  String get proPricingFaqQ1;

  /// No description provided for @proPricingFaqA1.
  ///
  /// In en, this message translates to:
  /// **'The shared quota resets automatically on its rolling window shown in the live usage ledger above. For continuous writing sessions, switch to Own Key with zero waiting.'**
  String get proPricingFaqA1;

  /// No description provided for @proPricingFaqQ2.
  ///
  /// In en, this message translates to:
  /// **'Can I pay for Pro Managed right now?'**
  String get proPricingFaqQ2;

  /// No description provided for @proPricingFaqA2.
  ///
  /// In en, this message translates to:
  /// **'Not yet. Online payment and subscription billing are not enabled, so this page never charges you. Use the shared Free quota or connect your own model provider in the meantime.'**
  String get proPricingFaqA2;

  /// No description provided for @proPricingFaqQ3.
  ///
  /// In en, this message translates to:
  /// **'Are my writing drafts private, and can I export my data?'**
  String get proPricingFaqQ3;

  /// No description provided for @proPricingFaqA3.
  ///
  /// In en, this message translates to:
  /// **'Yes. Drafts stay inside your private writing history unless you explicitly post them. You can export your posts and visible bookmark references as JSON or Markdown anytime without paying.'**
  String get proPricingFaqA3;

  /// No description provided for @proPricingFaqQ4.
  ///
  /// In en, this message translates to:
  /// **'How does Personal Self-Host differ from using this hosted site?'**
  String get proPricingFaqQ4;

  /// No description provided for @proPricingFaqA4.
  ///
  /// In en, this message translates to:
  /// **'Both share the same core features. Using this site requires zero setup; self-hosting via Docker lets you keep the database, uploaded media, and local Ollama models entirely on your own hardware.'**
  String get proPricingFaqA4;

  /// No description provided for @proPricingBillingViewPlans.
  ///
  /// In en, this message translates to:
  /// **'View plan comparison'**
  String get proPricingBillingViewPlans;

  /// No description provided for @chatSelectConversation.
  ///
  /// In en, this message translates to:
  /// **'Select a conversation to start chatting'**
  String get chatSelectConversation;

  /// No description provided for @chatSelectConversationHint.
  ///
  /// In en, this message translates to:
  /// **'Pick a direct message or group channel from the list'**
  String get chatSelectConversationHint;

  /// No description provided for @chatDateToday.
  ///
  /// In en, this message translates to:
  /// **'Today'**
  String get chatDateToday;

  /// No description provided for @chatDateYesterday.
  ///
  /// In en, this message translates to:
  /// **'Yesterday'**
  String get chatDateYesterday;

  /// No description provided for @groupJoinedCheck.
  ///
  /// In en, this message translates to:
  /// **'Joined'**
  String get groupJoinedCheck;

  /// No description provided for @rightRailTrending.
  ///
  /// In en, this message translates to:
  /// **'Trending'**
  String get rightRailTrending;

  /// No description provided for @rightRailWhoToFollow.
  ///
  /// In en, this message translates to:
  /// **'Who to follow'**
  String get rightRailWhoToFollow;

  /// No description provided for @rightRailEmptyTrending.
  ///
  /// In en, this message translates to:
  /// **'Sign in to discover trending topics'**
  String get rightRailEmptyTrending;

  /// No description provided for @rightRailNoTrending.
  ///
  /// In en, this message translates to:
  /// **'No trending topics yet'**
  String get rightRailNoTrending;

  /// No description provided for @rightRailEmptyUsers.
  ///
  /// In en, this message translates to:
  /// **'No suggestions right now'**
  String get rightRailEmptyUsers;

  /// No description provided for @rightRailFollow.
  ///
  /// In en, this message translates to:
  /// **'Follow'**
  String get rightRailFollow;

  /// No description provided for @rightRailFollowing.
  ///
  /// In en, this message translates to:
  /// **'Following'**
  String get rightRailFollowing;

  /// No description provided for @rightRailPostsCount.
  ///
  /// In en, this message translates to:
  /// **'{count} posts'**
  String rightRailPostsCount({required String count});

  /// No description provided for @authTerms.
  ///
  /// In en, this message translates to:
  /// **'Terms'**
  String get authTerms;

  /// No description provided for @visibilityTitle.
  ///
  /// In en, this message translates to:
  /// **'Blocked and muted accounts'**
  String get visibilityTitle;

  /// No description provided for @visibilityActions.
  ///
  /// In en, this message translates to:
  /// **'Relationship actions'**
  String get visibilityActions;

  /// No description provided for @visibilityBlocks.
  ///
  /// In en, this message translates to:
  /// **'Blocked'**
  String get visibilityBlocks;

  /// No description provided for @visibilityMutes.
  ///
  /// In en, this message translates to:
  /// **'Muted'**
  String get visibilityMutes;

  /// No description provided for @visibilityBlock.
  ///
  /// In en, this message translates to:
  /// **'Block'**
  String get visibilityBlock;

  /// No description provided for @visibilityMute.
  ///
  /// In en, this message translates to:
  /// **'Mute indefinitely'**
  String get visibilityMute;

  /// No description provided for @visibilityMuteDay.
  ///
  /// In en, this message translates to:
  /// **'Mute for 24 hours'**
  String get visibilityMuteDay;

  /// No description provided for @visibilityUnblock.
  ///
  /// In en, this message translates to:
  /// **'Unblock'**
  String get visibilityUnblock;

  /// No description provided for @visibilityUnmute.
  ///
  /// In en, this message translates to:
  /// **'Unmute'**
  String get visibilityUnmute;

  /// No description provided for @visibilityPermanent.
  ///
  /// In en, this message translates to:
  /// **'Muted indefinitely'**
  String get visibilityPermanent;

  /// No description provided for @visibilityUntil.
  ///
  /// In en, this message translates to:
  /// **'Muted until {date}'**
  String visibilityUntil({required String date});

  /// No description provided for @visibilityLoading.
  ///
  /// In en, this message translates to:
  /// **'Loading accounts…'**
  String get visibilityLoading;

  /// No description provided for @visibilityLoadFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not load accounts.'**
  String get visibilityLoadFailed;

  /// No description provided for @visibilityRetry.
  ///
  /// In en, this message translates to:
  /// **'Retry'**
  String get visibilityRetry;

  /// No description provided for @visibilityEmptyBlocks.
  ///
  /// In en, this message translates to:
  /// **'No blocked accounts.'**
  String get visibilityEmptyBlocks;

  /// No description provided for @visibilityEmptyMutes.
  ///
  /// In en, this message translates to:
  /// **'No muted accounts.'**
  String get visibilityEmptyMutes;

  /// No description provided for @visibilityPrevious.
  ///
  /// In en, this message translates to:
  /// **'Previous'**
  String get visibilityPrevious;

  /// No description provided for @visibilityNext.
  ///
  /// In en, this message translates to:
  /// **'Next'**
  String get visibilityNext;

  /// No description provided for @visibilityConfirmBlock.
  ///
  /// In en, this message translates to:
  /// **'Blocking {name} will remove follows in both directions.'**
  String visibilityConfirmBlock({required String name});

  /// No description provided for @visibilitySaved.
  ///
  /// In en, this message translates to:
  /// **'Relationship updated'**
  String get visibilitySaved;

  /// No description provided for @visibilitySessionChanged.
  ///
  /// In en, this message translates to:
  /// **'Your account changed. Go back and reopen this page.'**
  String get visibilitySessionChanged;

  /// No description provided for @aiAvailabilityLoading.
  ///
  /// In en, this message translates to:
  /// **'Reading feature status…'**
  String get aiAvailabilityLoading;

  /// No description provided for @aiAvailabilityEnabled.
  ///
  /// In en, this message translates to:
  /// **'Generation is enabled.'**
  String get aiAvailabilityEnabled;

  /// No description provided for @aiAvailabilitySelectExplicitly.
  ///
  /// In en, this message translates to:
  /// **'Explicitly use this skill'**
  String get aiAvailabilitySelectExplicitly;

  /// No description provided for @aiAvailabilityModelConfigRevision.
  ///
  /// In en, this message translates to:
  /// **'Current model configuration revision {revision}'**
  String aiAvailabilityModelConfigRevision({required String revision});

  /// No description provided for @aiAvailabilityDisabled.
  ///
  /// In en, this message translates to:
  /// **'Generation is disabled. You can still view or delete past conversations.'**
  String get aiAvailabilityDisabled;

  /// No description provided for @aiAvailabilityUnconfigured.
  ///
  /// In en, this message translates to:
  /// **'Model configuration is unavailable. You can still view or delete past conversations.'**
  String get aiAvailabilityUnconfigured;

  /// No description provided for @aiAvailabilityUnknown.
  ///
  /// In en, this message translates to:
  /// **'Feature status is unavailable. Refresh to try again.'**
  String get aiAvailabilityUnknown;

  /// No description provided for @aiAvailabilityRefresh.
  ///
  /// In en, this message translates to:
  /// **'Refresh feature status'**
  String get aiAvailabilityRefresh;

  /// No description provided for @aiSkillMetadata.
  ///
  /// In en, this message translates to:
  /// **'Skill · {name} · v{version} · {status}'**
  String aiSkillMetadata({
    required String name,
    required String status,
    required String version,
  });

  /// No description provided for @aiSkillKnowledgeAnswer.
  ///
  /// In en, this message translates to:
  /// **'Knowledge answers'**
  String get aiSkillKnowledgeAnswer;

  /// No description provided for @aiSkillWritingDraft.
  ///
  /// In en, this message translates to:
  /// **'Writing drafts'**
  String get aiSkillWritingDraft;

  /// No description provided for @aiSkillGroupBrief.
  ///
  /// In en, this message translates to:
  /// **'Group briefs'**
  String get aiSkillGroupBrief;

  /// No description provided for @aiSkillModerationAdvice.
  ///
  /// In en, this message translates to:
  /// **'Moderation advice'**
  String get aiSkillModerationAdvice;

  /// No description provided for @aiSkillEnabled.
  ///
  /// In en, this message translates to:
  /// **'Enabled'**
  String get aiSkillEnabled;

  /// No description provided for @aiSkillDisabled.
  ///
  /// In en, this message translates to:
  /// **'Disabled'**
  String get aiSkillDisabled;

  /// No description provided for @aiModelVersion.
  ///
  /// In en, this message translates to:
  /// **'Model version'**
  String get aiModelVersion;

  /// No description provided for @aiReplyConfigRevision.
  ///
  /// In en, this message translates to:
  /// **'Generated with configuration {revision}'**
  String aiReplyConfigRevision({required String revision});

  /// No description provided for @aiKnowledgeTitle.
  ///
  /// In en, this message translates to:
  /// **'AI knowledge assistant'**
  String get aiKnowledgeTitle;

  /// No description provided for @aiKnowledgeScopeLabel.
  ///
  /// In en, this message translates to:
  /// **'Knowledge scope'**
  String get aiKnowledgeScopeLabel;

  /// No description provided for @aiKnowledgeScopePublic.
  ///
  /// In en, this message translates to:
  /// **'Public knowledge'**
  String get aiKnowledgeScopePublic;

  /// No description provided for @aiKnowledgeScopePersonal.
  ///
  /// In en, this message translates to:
  /// **'My bookmarks and posts'**
  String get aiKnowledgeScopePersonal;

  /// No description provided for @aiKnowledgeScopeGroup.
  ///
  /// In en, this message translates to:
  /// **'My groups'**
  String get aiKnowledgeScopeGroup;

  /// No description provided for @aiKnowledgeScopeChecking.
  ///
  /// In en, this message translates to:
  /// **'Checking knowledge access…'**
  String get aiKnowledgeScopeChecking;

  /// No description provided for @aiKnowledgeScopeChooseGroup.
  ///
  /// In en, this message translates to:
  /// **'Select a group'**
  String get aiKnowledgeScopeChooseGroup;

  /// No description provided for @aiKnowledgeScopeNoGroups.
  ///
  /// In en, this message translates to:
  /// **'You have no groups available for knowledge Q&A.'**
  String get aiKnowledgeScopeNoGroups;

  /// No description provided for @aiKnowledgeAllComments.
  ///
  /// In en, this message translates to:
  /// **'View all comments'**
  String get aiKnowledgeAllComments;

  /// No description provided for @aiKnowledgeCitedCommentMissing.
  ///
  /// In en, this message translates to:
  /// **'The cited comment is unavailable.'**
  String get aiKnowledgeCitedCommentMissing;

  /// No description provided for @aiKnowledgeDescription.
  ///
  /// In en, this message translates to:
  /// **'Answers questions using sources in the selected scope. Review the cited sources.'**
  String get aiKnowledgeDescription;

  /// No description provided for @aiKnowledgeEmpty.
  ///
  /// In en, this message translates to:
  /// **'Ask a question about the selected knowledge scope'**
  String get aiKnowledgeEmpty;

  /// No description provided for @aiKnowledgeHistoryEmpty.
  ///
  /// In en, this message translates to:
  /// **'No knowledge conversations yet'**
  String get aiKnowledgeHistoryEmpty;

  /// No description provided for @aiKnowledgePlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Ask a question about the community'**
  String get aiKnowledgePlaceholder;

  /// No description provided for @aiKnowledgeSearchLabel.
  ///
  /// In en, this message translates to:
  /// **'Search phrase'**
  String get aiKnowledgeSearchLabel;

  /// No description provided for @aiKnowledgeSearchPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Enter text found in your sources'**
  String get aiKnowledgeSearchPlaceholder;

  /// No description provided for @aiKnowledgeSearchHint.
  ///
  /// In en, this message translates to:
  /// **'Exact text match; edit this phrase to retry.'**
  String get aiKnowledgeSearchHint;

  /// No description provided for @aiKnowledgeSearchInvalid.
  ///
  /// In en, this message translates to:
  /// **'Enter a search phrase of at most 256 UTF-8 bytes without control characters.'**
  String get aiKnowledgeSearchInvalid;

  /// No description provided for @aiKnowledgeInsufficient.
  ///
  /// In en, this message translates to:
  /// **'No matching sources were found in this scope. Try different text.'**
  String get aiKnowledgeInsufficient;

  /// No description provided for @aiKnowledgeSources.
  ///
  /// In en, this message translates to:
  /// **'Sources'**
  String get aiKnowledgeSources;

  /// No description provided for @aiKnowledgeRecheckSources.
  ///
  /// In en, this message translates to:
  /// **'Recheck sources'**
  String get aiKnowledgeRecheckSources;

  /// No description provided for @aiKnowledgePost.
  ///
  /// In en, this message translates to:
  /// **'Post'**
  String get aiKnowledgePost;

  /// No description provided for @aiKnowledgeComment.
  ///
  /// In en, this message translates to:
  /// **'Comment'**
  String get aiKnowledgeComment;

  /// No description provided for @aiKnowledgeGroupPost.
  ///
  /// In en, this message translates to:
  /// **'Group post'**
  String get aiKnowledgeGroupPost;

  /// No description provided for @aiKnowledgeGroupComment.
  ///
  /// In en, this message translates to:
  /// **'Group comment'**
  String get aiKnowledgeGroupComment;

  /// No description provided for @aiKnowledgeGroupKnowledgeDoc.
  ///
  /// In en, this message translates to:
  /// **'Group document #{id} · Revision {revision}'**
  String aiKnowledgeGroupKnowledgeDoc({
    required String id,
    required String revision,
  });

  /// No description provided for @aiKnowledgeTerms.
  ///
  /// In en, this message translates to:
  /// **'Platform terms'**
  String get aiKnowledgeTerms;

  /// No description provided for @aiWritingTitle.
  ///
  /// In en, this message translates to:
  /// **'AI writing assistant'**
  String get aiWritingTitle;

  /// No description provided for @aiWritingHistory.
  ///
  /// In en, this message translates to:
  /// **'Conversation history'**
  String get aiWritingHistory;

  /// No description provided for @aiWritingConversationTitle.
  ///
  /// In en, this message translates to:
  /// **'Conversation title (optional)'**
  String get aiWritingConversationTitle;

  /// No description provided for @aiWritingConversationTitleTooLong.
  ///
  /// In en, this message translates to:
  /// **'Shorten the title before saving.'**
  String get aiWritingConversationTitleTooLong;

  /// No description provided for @aiWritingNew.
  ///
  /// In en, this message translates to:
  /// **'New conversation'**
  String get aiWritingNew;

  /// No description provided for @aiWritingHistoryEmpty.
  ///
  /// In en, this message translates to:
  /// **'No writing conversations yet'**
  String get aiWritingHistoryEmpty;

  /// No description provided for @aiWritingHistoryFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not load conversation history. Please retry.'**
  String get aiWritingHistoryFailed;

  /// No description provided for @aiWritingReplySaved.
  ///
  /// In en, this message translates to:
  /// **'The reply was saved. Refresh the conversation to view it.'**
  String get aiWritingReplySaved;

  /// No description provided for @aiWritingMore.
  ///
  /// In en, this message translates to:
  /// **'Load more'**
  String get aiWritingMore;

  /// No description provided for @aiWritingDelete.
  ///
  /// In en, this message translates to:
  /// **'Delete conversation'**
  String get aiWritingDelete;

  /// No description provided for @aiWritingDeleteTitle.
  ///
  /// In en, this message translates to:
  /// **'Delete this conversation?'**
  String get aiWritingDeleteTitle;

  /// No description provided for @aiWritingDeletePrompt.
  ///
  /// In en, this message translates to:
  /// **'The conversation and its messages will be deleted and cannot be restored here.'**
  String get aiWritingDeletePrompt;

  /// No description provided for @aiWritingConversationMissing.
  ///
  /// In en, this message translates to:
  /// **'This conversation is unavailable. You can start a new one.'**
  String get aiWritingConversationMissing;

  /// No description provided for @aiWritingDeleteUnknown.
  ///
  /// In en, this message translates to:
  /// **'Deletion was not confirmed. Refresh the conversation or try again later.'**
  String get aiWritingDeleteUnknown;

  /// No description provided for @aiWritingCancel.
  ///
  /// In en, this message translates to:
  /// **'Cancel'**
  String get aiWritingCancel;

  /// No description provided for @aiWritingDescription.
  ///
  /// In en, this message translates to:
  /// **'Drafts are for review and are never published automatically.'**
  String get aiWritingDescription;

  /// No description provided for @aiWritingEmpty.
  ///
  /// In en, this message translates to:
  /// **'Describe what you want to write'**
  String get aiWritingEmpty;

  /// No description provided for @aiWritingPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Describe your writing request'**
  String get aiWritingPlaceholder;

  /// No description provided for @aiWritingModeLabel.
  ///
  /// In en, this message translates to:
  /// **'Writing mode'**
  String get aiWritingModeLabel;

  /// No description provided for @aiWritingSourcePlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Paste the source text'**
  String get aiWritingSourcePlaceholder;

  /// No description provided for @aiWritingSummarizePost.
  ///
  /// In en, this message translates to:
  /// **'Summarize discussion with AI'**
  String get aiWritingSummarizePost;

  /// No description provided for @aiWritingSummaryUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Could not read this public discussion. Refresh and try again.'**
  String get aiWritingSummaryUnavailable;

  /// No description provided for @aiWritingDiscussionPrefilled.
  ///
  /// In en, this message translates to:
  /// **'The public post and some loaded comments are ready to review. You can edit them before sending.'**
  String get aiWritingDiscussionPrefilled;

  /// No description provided for @aiWritingModeDraft.
  ///
  /// In en, this message translates to:
  /// **'Draft'**
  String get aiWritingModeDraft;

  /// No description provided for @aiWritingModePolish.
  ///
  /// In en, this message translates to:
  /// **'Polish'**
  String get aiWritingModePolish;

  /// No description provided for @aiWritingModeTags.
  ///
  /// In en, this message translates to:
  /// **'Suggest tags'**
  String get aiWritingModeTags;

  /// No description provided for @aiWritingModeSummary.
  ///
  /// In en, this message translates to:
  /// **'Summarize discussion'**
  String get aiWritingModeSummary;

  /// No description provided for @aiWritingInstructionPolish.
  ///
  /// In en, this message translates to:
  /// **'Polish the following text for clarity while preserving its meaning and facts.'**
  String get aiWritingInstructionPolish;

  /// No description provided for @aiWritingInstructionTags.
  ///
  /// In en, this message translates to:
  /// **'Suggest up to five relevant tags for the following text and briefly explain your choices.'**
  String get aiWritingInstructionTags;

  /// No description provided for @aiWritingInstructionSummary.
  ///
  /// In en, this message translates to:
  /// **'Summarize the following discussion. List the main viewpoints, confirmed conclusions, and open questions.'**
  String get aiWritingInstructionSummary;

  /// No description provided for @aiWritingSend.
  ///
  /// In en, this message translates to:
  /// **'Send'**
  String get aiWritingSend;

  /// No description provided for @aiWritingBytes.
  ///
  /// In en, this message translates to:
  /// **'bytes'**
  String get aiWritingBytes;

  /// No description provided for @aiWritingRetry.
  ///
  /// In en, this message translates to:
  /// **'Retry response'**
  String get aiWritingRetry;

  /// No description provided for @aiWritingReplyCopied.
  ///
  /// In en, this message translates to:
  /// **'Reply copied'**
  String get aiWritingReplyCopied;

  /// No description provided for @aiWritingCopyFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not copy. Select the text to copy it manually.'**
  String get aiWritingCopyFailed;

  /// No description provided for @aiWritingCopyReply.
  ///
  /// In en, this message translates to:
  /// **'Copy reply'**
  String get aiWritingCopyReply;

  /// No description provided for @aiWritingUseAsPost.
  ///
  /// In en, this message translates to:
  /// **'Use as post'**
  String get aiWritingUseAsPost;

  /// No description provided for @aiWritingApplyToComposer.
  ///
  /// In en, this message translates to:
  /// **'Use in current post'**
  String get aiWritingApplyToComposer;

  /// No description provided for @aiProviderTitle.
  ///
  /// In en, this message translates to:
  /// **'Personal AI provider'**
  String get aiProviderTitle;

  /// No description provided for @aiProviderScope.
  ///
  /// In en, this message translates to:
  /// **'Used only for your personal AI writing.'**
  String get aiProviderScope;

  /// No description provided for @aiProviderPreset.
  ///
  /// In en, this message translates to:
  /// **'Provider preset'**
  String get aiProviderPreset;

  /// No description provided for @aiProviderPresetDefault.
  ///
  /// In en, this message translates to:
  /// **'Default OpenAI endpoint'**
  String get aiProviderPresetDefault;

  /// No description provided for @aiProviderPresetProvided.
  ///
  /// In en, this message translates to:
  /// **'Administrator preset'**
  String get aiProviderPresetProvided;

  /// No description provided for @aiProviderAddress.
  ///
  /// In en, this message translates to:
  /// **'Service URL'**
  String get aiProviderAddress;

  /// No description provided for @aiProviderModel.
  ///
  /// In en, this message translates to:
  /// **'Model ID'**
  String get aiProviderModel;

  /// No description provided for @aiProviderInvalidModel.
  ///
  /// In en, this message translates to:
  /// **'Enter a valid model ID.'**
  String get aiProviderInvalidModel;

  /// No description provided for @aiProviderKey.
  ///
  /// In en, this message translates to:
  /// **'API key'**
  String get aiProviderKey;

  /// No description provided for @aiProviderEnterKey.
  ///
  /// In en, this message translates to:
  /// **'Enter the API key for this preset.'**
  String get aiProviderEnterKey;

  /// No description provided for @aiProviderKeepKey.
  ///
  /// In en, this message translates to:
  /// **'Leave blank to keep the saved key.'**
  String get aiProviderKeepKey;

  /// No description provided for @aiProviderInvalidKey.
  ///
  /// In en, this message translates to:
  /// **'Use 1–512 printable ASCII characters without spaces.'**
  String get aiProviderInvalidKey;

  /// No description provided for @aiProviderEnable.
  ///
  /// In en, this message translates to:
  /// **'Enable for personal AI writing'**
  String get aiProviderEnable;

  /// No description provided for @aiProviderUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Personal AI setup is unavailable on this server.'**
  String get aiProviderUnavailable;

  /// No description provided for @aiProviderReconnect.
  ///
  /// In en, this message translates to:
  /// **'Enter the API key again to reconnect.'**
  String get aiProviderReconnect;

  /// No description provided for @aiProviderTest.
  ///
  /// In en, this message translates to:
  /// **'Test saved connection'**
  String get aiProviderTest;

  /// No description provided for @aiProviderRemove.
  ///
  /// In en, this message translates to:
  /// **'Remove connection'**
  String get aiProviderRemove;

  /// No description provided for @aiProviderRemoveTitle.
  ///
  /// In en, this message translates to:
  /// **'Remove the saved personal AI connection?'**
  String get aiProviderRemoveTitle;

  /// No description provided for @aiProviderConfirmRemove.
  ///
  /// In en, this message translates to:
  /// **'Confirm removal'**
  String get aiProviderConfirmRemove;

  /// No description provided for @aiProviderSaved.
  ///
  /// In en, this message translates to:
  /// **'Connection settings saved.'**
  String get aiProviderSaved;

  /// No description provided for @aiProviderVerified.
  ///
  /// In en, this message translates to:
  /// **'Connection verified.'**
  String get aiProviderVerified;

  /// No description provided for @aiProviderRemoved.
  ///
  /// In en, this message translates to:
  /// **'Connection removed.'**
  String get aiProviderRemoved;

  /// No description provided for @aiProviderLoadFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not read personal AI provider settings.'**
  String get aiProviderLoadFailed;

  /// No description provided for @aiProviderSaveFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not confirm the save. Refresh settings before trying again.'**
  String get aiProviderSaveFailed;

  /// No description provided for @aiProviderTestFailed.
  ///
  /// In en, this message translates to:
  /// **'Connection test failed. Check your saved model and API key.'**
  String get aiProviderTestFailed;

  /// No description provided for @aiProviderRemoveFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not confirm removal. Refresh settings before trying again.'**
  String get aiProviderRemoveFailed;

  /// No description provided for @aiWritingComposerSource.
  ///
  /// In en, this message translates to:
  /// **'Review the text before sending. Using a reply replaces only the text in your post editor.'**
  String get aiWritingComposerSource;

  /// No description provided for @aiWritingPostTooLong.
  ///
  /// In en, this message translates to:
  /// **'Shorten the post to 280 characters or fewer. The reply stays unchanged.'**
  String get aiWritingPostTooLong;

  /// No description provided for @aiWritingEditPost.
  ///
  /// In en, this message translates to:
  /// **'Edit and use as post'**
  String get aiWritingEditPost;

  /// No description provided for @aiWritingShorten.
  ///
  /// In en, this message translates to:
  /// **'Shorten to 280 characters'**
  String get aiWritingShorten;

  /// No description provided for @aiWritingShortenPrompt.
  ///
  /// In en, this message translates to:
  /// **'Shorten the following reply to a post of at most 280 characters. Preserve facts and qualifications. Return only the post text.'**
  String get aiWritingShortenPrompt;

  /// No description provided for @aiWritingKeepInput.
  ///
  /// In en, this message translates to:
  /// **'Finish the current draft first to avoid overwriting it.'**
  String get aiWritingKeepInput;

  /// No description provided for @aiWritingPostDraft.
  ///
  /// In en, this message translates to:
  /// **'Post draft'**
  String get aiWritingPostDraft;

  /// No description provided for @aiWritingDiscussionChanged.
  ///
  /// In en, this message translates to:
  /// **'The public discussion changed or could not be verified. Reopen the original post.'**
  String get aiWritingDiscussionChanged;

  /// No description provided for @aiWritingStop.
  ///
  /// In en, this message translates to:
  /// **'Stop generating'**
  String get aiWritingStop;

  /// No description provided for @aiWritingStopped.
  ///
  /// In en, this message translates to:
  /// **'Stopped waiting for the response. Refresh the conversation to check whether it was saved.'**
  String get aiWritingStopped;

  /// No description provided for @aiWritingRefresh.
  ///
  /// In en, this message translates to:
  /// **'Refresh conversation'**
  String get aiWritingRefresh;

  /// No description provided for @aiWritingFailed.
  ///
  /// In en, this message translates to:
  /// **'Generation or loading failed. Refresh the conversation and try again.'**
  String get aiWritingFailed;

  /// No description provided for @aiWritingAppendUnknown.
  ///
  /// In en, this message translates to:
  /// **'The message submission result is unknown. Refresh the conversation before continuing.'**
  String get aiWritingAppendUnknown;

  /// No description provided for @aiWritingSequenceConflict.
  ///
  /// In en, this message translates to:
  /// **'This conversation has changed. Review the latest messages before generating again.'**
  String get aiWritingSequenceConflict;

  /// No description provided for @aiWritingTooLong.
  ///
  /// In en, this message translates to:
  /// **'The message exceeds 65536 bytes. Please shorten it.'**
  String get aiWritingTooLong;

  /// No description provided for @appTitle.
  ///
  /// In en, this message translates to:
  /// **'NekoTribe'**
  String get appTitle;

  /// No description provided for @windowMinimize.
  ///
  /// In en, this message translates to:
  /// **'Minimize'**
  String get windowMinimize;

  /// No description provided for @windowMaximize.
  ///
  /// In en, this message translates to:
  /// **'Maximize'**
  String get windowMaximize;

  /// No description provided for @windowRestore.
  ///
  /// In en, this message translates to:
  /// **'Restore'**
  String get windowRestore;

  /// No description provided for @windowClose.
  ///
  /// In en, this message translates to:
  /// **'Close'**
  String get windowClose;

  /// No description provided for @tabHome.
  ///
  /// In en, this message translates to:
  /// **'Home'**
  String get tabHome;

  /// No description provided for @tabDiscover.
  ///
  /// In en, this message translates to:
  /// **'Discover'**
  String get tabDiscover;

  /// No description provided for @tabNotifications.
  ///
  /// In en, this message translates to:
  /// **'Alerts'**
  String get tabNotifications;

  /// No description provided for @tabMessages.
  ///
  /// In en, this message translates to:
  /// **'Chat'**
  String get tabMessages;

  /// No description provided for @tabProfile.
  ///
  /// In en, this message translates to:
  /// **'Profile'**
  String get tabProfile;

  /// No description provided for @authLogin.
  ///
  /// In en, this message translates to:
  /// **'Sign in'**
  String get authLogin;

  /// No description provided for @githubOauthSignIn.
  ///
  /// In en, this message translates to:
  /// **'Sign in with GitHub'**
  String get githubOauthSignIn;

  /// No description provided for @githubOauthTitle.
  ///
  /// In en, this message translates to:
  /// **'GitHub account'**
  String get githubOauthTitle;

  /// No description provided for @githubOauthLink.
  ///
  /// In en, this message translates to:
  /// **'Link GitHub'**
  String get githubOauthLink;

  /// No description provided for @githubOauthUnlink.
  ///
  /// In en, this message translates to:
  /// **'Unlink GitHub'**
  String get githubOauthUnlink;

  /// No description provided for @githubOauthUnlinkConfirm.
  ///
  /// In en, this message translates to:
  /// **'Unlink this GitHub account?'**
  String get githubOauthUnlinkConfirm;

  /// No description provided for @githubOauthUnlinked.
  ///
  /// In en, this message translates to:
  /// **'No linked GitHub account.'**
  String get githubOauthUnlinked;

  /// No description provided for @githubOauthOpen.
  ///
  /// In en, this message translates to:
  /// **'Open GitHub'**
  String get githubOauthOpen;

  /// No description provided for @githubOauthOpenHint.
  ///
  /// In en, this message translates to:
  /// **'Return to this window after authorizing on GitHub.'**
  String get githubOauthOpenHint;

  /// No description provided for @githubOauthWaiting.
  ///
  /// In en, this message translates to:
  /// **'Waiting for GitHub authorization.'**
  String get githubOauthWaiting;

  /// No description provided for @githubOauthOpenFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not open GitHub. Try again.'**
  String get githubOauthOpenFailed;

  /// No description provided for @githubOauthExpired.
  ///
  /// In en, this message translates to:
  /// **'Authorization expired. Start again.'**
  String get githubOauthExpired;

  /// No description provided for @githubOauthAuthorizationFailed.
  ///
  /// In en, this message translates to:
  /// **'GitHub authorization ended or the GitHub account is not linked.'**
  String get githubOauthAuthorizationFailed;

  /// No description provided for @githubOauthConflict.
  ///
  /// In en, this message translates to:
  /// **'Could not change the GitHub link. Check for conflicting links and keep at least one sign-in method.'**
  String get githubOauthConflict;

  /// No description provided for @githubOauthUnavailable.
  ///
  /// In en, this message translates to:
  /// **'GitHub sign-in is unavailable on this server.'**
  String get githubOauthUnavailable;

  /// No description provided for @passkeysSignIn.
  ///
  /// In en, this message translates to:
  /// **'Sign in with a passkey'**
  String get passkeysSignIn;

  /// No description provided for @passkeysTitle.
  ///
  /// In en, this message translates to:
  /// **'Passkeys'**
  String get passkeysTitle;

  /// No description provided for @passkeysAdd.
  ///
  /// In en, this message translates to:
  /// **'Register passkey'**
  String get passkeysAdd;

  /// No description provided for @passkeysRemove.
  ///
  /// In en, this message translates to:
  /// **'Remove passkey'**
  String get passkeysRemove;

  /// No description provided for @passkeysName.
  ///
  /// In en, this message translates to:
  /// **'Name (optional)'**
  String get passkeysName;

  /// No description provided for @passkeysNameTooLong.
  ///
  /// In en, this message translates to:
  /// **'Enter a name of up to 80 characters.'**
  String get passkeysNameTooLong;

  /// No description provided for @passkeysEmpty.
  ///
  /// In en, this message translates to:
  /// **'No passkeys registered.'**
  String get passkeysEmpty;

  /// No description provided for @passkeysCreated.
  ///
  /// In en, this message translates to:
  /// **'Registered'**
  String get passkeysCreated;

  /// No description provided for @passkeysLastUsed.
  ///
  /// In en, this message translates to:
  /// **'Last used'**
  String get passkeysLastUsed;

  /// No description provided for @passkeysServerUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Passkeys are unavailable on this server.'**
  String get passkeysServerUnavailable;

  /// No description provided for @passkeysDeviceUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Passkeys are unavailable on this device or browser.'**
  String get passkeysDeviceUnavailable;

  /// No description provided for @passkeysDomainUnavailable.
  ///
  /// In en, this message translates to:
  /// **'This device or website is not associated with the passkey domain.'**
  String get passkeysDomainUnavailable;

  /// No description provided for @passkeysNoAvailableCredentials.
  ///
  /// In en, this message translates to:
  /// **'No passkeys are available for this server.'**
  String get passkeysNoAvailableCredentials;

  /// No description provided for @authSecureBrowserRequired.
  ///
  /// In en, this message translates to:
  /// **'Secure sign-in storage is unavailable. Open the site over HTTPS or use localhost for local development.'**
  String get authSecureBrowserRequired;

  /// No description provided for @authRegister.
  ///
  /// In en, this message translates to:
  /// **'Sign up'**
  String get authRegister;

  /// No description provided for @authLogout.
  ///
  /// In en, this message translates to:
  /// **'Sign out'**
  String get authLogout;

  /// No description provided for @authAccount.
  ///
  /// In en, this message translates to:
  /// **'Email / Username'**
  String get authAccount;

  /// No description provided for @authPassword.
  ///
  /// In en, this message translates to:
  /// **'Password'**
  String get authPassword;

  /// No description provided for @authConfirmPassword.
  ///
  /// In en, this message translates to:
  /// **'Confirm password'**
  String get authConfirmPassword;

  /// No description provided for @authUsername.
  ///
  /// In en, this message translates to:
  /// **'Username'**
  String get authUsername;

  /// No description provided for @authDisplayName.
  ///
  /// In en, this message translates to:
  /// **'Display name'**
  String get authDisplayName;

  /// No description provided for @authOtp.
  ///
  /// In en, this message translates to:
  /// **'Code'**
  String get authOtp;

  /// No description provided for @authSendOtp.
  ///
  /// In en, this message translates to:
  /// **'Send code'**
  String get authSendOtp;

  /// No description provided for @authOtpRetrySeconds.
  ///
  /// In en, this message translates to:
  /// **'Retry in {seconds}s'**
  String authOtpRetrySeconds({required String seconds});

  /// No description provided for @authOtpSent.
  ///
  /// In en, this message translates to:
  /// **'OTP sent'**
  String get authOtpSent;

  /// No description provided for @authPasswordReset.
  ///
  /// In en, this message translates to:
  /// **'Password reset'**
  String get authPasswordReset;

  /// No description provided for @authForgotPassword.
  ///
  /// In en, this message translates to:
  /// **'Forgot?'**
  String get authForgotPassword;

  /// No description provided for @authTwoFactorCode.
  ///
  /// In en, this message translates to:
  /// **'2FA code'**
  String get authTwoFactorCode;

  /// No description provided for @authSubmit.
  ///
  /// In en, this message translates to:
  /// **'Submit'**
  String get authSubmit;

  /// No description provided for @authSignInRequired.
  ///
  /// In en, this message translates to:
  /// **'Please sign in to continue.'**
  String get authSignInRequired;

  /// No description provided for @authRememberMe.
  ///
  /// In en, this message translates to:
  /// **'Remember me'**
  String get authRememberMe;

  /// No description provided for @authInviteCodeOptional.
  ///
  /// In en, this message translates to:
  /// **'Invite code (optional)'**
  String get authInviteCodeOptional;

  /// No description provided for @authOtpRequired.
  ///
  /// In en, this message translates to:
  /// **'Please request a verification code first'**
  String get authOtpRequired;

  /// No description provided for @authPasswordMismatch.
  ///
  /// In en, this message translates to:
  /// **'Passwords do not match'**
  String get authPasswordMismatch;

  /// No description provided for @authPasswordTooShort.
  ///
  /// In en, this message translates to:
  /// **'Password must be at least 6 characters long.'**
  String get authPasswordTooShort;

  /// No description provided for @authEmailInvalid.
  ///
  /// In en, this message translates to:
  /// **'Enter a valid email address.'**
  String get authEmailInvalid;

  /// No description provided for @authNameTooShort.
  ///
  /// In en, this message translates to:
  /// **'Username and display name must be at least 2 characters long.'**
  String get authNameTooShort;

  /// No description provided for @authAgreeTerms.
  ///
  /// In en, this message translates to:
  /// **'I have read and agree to the Terms of Service'**
  String get authAgreeTerms;

  /// No description provided for @authAgreeTermsRequired.
  ///
  /// In en, this message translates to:
  /// **'Please agree to the Terms of Service'**
  String get authAgreeTermsRequired;

  /// No description provided for @authRegistered.
  ///
  /// In en, this message translates to:
  /// **'Registration complete. Please sign in'**
  String get authRegistered;

  /// No description provided for @authNoAccount.
  ///
  /// In en, this message translates to:
  /// **'Don\'t have an account?'**
  String get authNoAccount;

  /// No description provided for @authHaveAccount.
  ///
  /// In en, this message translates to:
  /// **'Already have an account?'**
  String get authHaveAccount;

  /// No description provided for @chatConversation.
  ///
  /// In en, this message translates to:
  /// **'Conversation'**
  String get chatConversation;

  /// No description provided for @chatEmptyMessages.
  ///
  /// In en, this message translates to:
  /// **'No messages yet'**
  String get chatEmptyMessages;

  /// No description provided for @chatSearchMessages.
  ///
  /// In en, this message translates to:
  /// **'Search channel messages'**
  String get chatSearchMessages;

  /// No description provided for @chatDmSearchMessages.
  ///
  /// In en, this message translates to:
  /// **'Search direct messages'**
  String get chatDmSearchMessages;

  /// No description provided for @chatSearchSender.
  ///
  /// In en, this message translates to:
  /// **'Sender'**
  String get chatSearchSender;

  /// No description provided for @chatSearchSelf.
  ///
  /// In en, this message translates to:
  /// **'Me'**
  String get chatSearchSelf;

  /// No description provided for @chatSearchStartDate.
  ///
  /// In en, this message translates to:
  /// **'Start date'**
  String get chatSearchStartDate;

  /// No description provided for @chatSearchEndDate.
  ///
  /// In en, this message translates to:
  /// **'End date'**
  String get chatSearchEndDate;

  /// No description provided for @chatSearchClear.
  ///
  /// In en, this message translates to:
  /// **'Clear filters'**
  String get chatSearchClear;

  /// No description provided for @chatSearchNoSenders.
  ///
  /// In en, this message translates to:
  /// **'No senders available'**
  String get chatSearchNoSenders;

  /// No description provided for @chatSearchDateRange.
  ///
  /// In en, this message translates to:
  /// **'Start date must be on or before the end date'**
  String get chatSearchDateRange;

  /// No description provided for @chatSearchQueryTooLong.
  ///
  /// In en, this message translates to:
  /// **'Use up to 400 bytes for the keyword'**
  String get chatSearchQueryTooLong;

  /// No description provided for @chatSearchEmpty.
  ///
  /// In en, this message translates to:
  /// **'No matching messages'**
  String get chatSearchEmpty;

  /// No description provided for @callStart.
  ///
  /// In en, this message translates to:
  /// **'Start a call'**
  String get callStart;

  /// No description provided for @callVoice.
  ///
  /// In en, this message translates to:
  /// **'Voice call'**
  String get callVoice;

  /// No description provided for @callVideo.
  ///
  /// In en, this message translates to:
  /// **'Video call'**
  String get callVideo;

  /// No description provided for @callIncomingVoice.
  ///
  /// In en, this message translates to:
  /// **'Incoming voice call'**
  String get callIncomingVoice;

  /// No description provided for @callIncomingVideo.
  ///
  /// In en, this message translates to:
  /// **'Incoming video call'**
  String get callIncomingVideo;

  /// No description provided for @callSelectMember.
  ///
  /// In en, this message translates to:
  /// **'Choose whom to call'**
  String get callSelectMember;

  /// No description provided for @callNoMembers.
  ///
  /// In en, this message translates to:
  /// **'No other members available'**
  String get callNoMembers;

  /// No description provided for @callAccept.
  ///
  /// In en, this message translates to:
  /// **'Accept'**
  String get callAccept;

  /// No description provided for @callReject.
  ///
  /// In en, this message translates to:
  /// **'Decline'**
  String get callReject;

  /// No description provided for @callHangup.
  ///
  /// In en, this message translates to:
  /// **'Hang up'**
  String get callHangup;

  /// No description provided for @callPreparing.
  ///
  /// In en, this message translates to:
  /// **'Preparing microphone or camera'**
  String get callPreparing;

  /// No description provided for @callRinging.
  ///
  /// In en, this message translates to:
  /// **'Waiting for an answer…'**
  String get callRinging;

  /// No description provided for @callConnecting.
  ///
  /// In en, this message translates to:
  /// **'Connecting…'**
  String get callConnecting;

  /// No description provided for @callRejected.
  ///
  /// In en, this message translates to:
  /// **'Call declined'**
  String get callRejected;

  /// No description provided for @callTimeout.
  ///
  /// In en, this message translates to:
  /// **'Call timed out'**
  String get callTimeout;

  /// No description provided for @callBusy.
  ///
  /// In en, this message translates to:
  /// **'A participant is already in a call'**
  String get callBusy;

  /// No description provided for @callUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Calling service is unavailable'**
  String get callUnavailable;

  /// No description provided for @callDisconnected.
  ///
  /// In en, this message translates to:
  /// **'Connection lost. Call ended.'**
  String get callDisconnected;

  /// No description provided for @callEnded.
  ///
  /// In en, this message translates to:
  /// **'Call ended'**
  String get callEnded;

  /// No description provided for @callAnsweredElsewhere.
  ///
  /// In en, this message translates to:
  /// **'Answered on another device'**
  String get callAnsweredElsewhere;

  /// No description provided for @callUnsupported.
  ///
  /// In en, this message translates to:
  /// **'Calls are unavailable on this platform'**
  String get callUnsupported;

  /// No description provided for @callInsecure.
  ///
  /// In en, this message translates to:
  /// **'Your browser requires a secure context for microphone and camera access'**
  String get callInsecure;

  /// No description provided for @callPermission.
  ///
  /// In en, this message translates to:
  /// **'Microphone or camera permission was denied'**
  String get callPermission;

  /// No description provided for @callDeviceUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Unable to access the microphone or camera'**
  String get callDeviceUnavailable;

  /// No description provided for @callFailed.
  ///
  /// In en, this message translates to:
  /// **'Unable to connect the call'**
  String get callFailed;

  /// No description provided for @chatDmEmpty.
  ///
  /// In en, this message translates to:
  /// **'No direct messages yet. Say hello!'**
  String get chatDmEmpty;

  /// No description provided for @chatDmRead.
  ///
  /// In en, this message translates to:
  /// **'Read'**
  String get chatDmRead;

  /// No description provided for @chatDmTyping.
  ///
  /// In en, this message translates to:
  /// **'Typing…'**
  String get chatDmTyping;

  /// No description provided for @chatChannelTyping.
  ///
  /// In en, this message translates to:
  /// **'Someone is typing…'**
  String get chatChannelTyping;

  /// No description provided for @chatDmContentSize.
  ///
  /// In en, this message translates to:
  /// **'Direct message text can be up to 4,000 bytes.'**
  String get chatDmContentSize;

  /// No description provided for @chatDmCancelReply.
  ///
  /// In en, this message translates to:
  /// **'Cancel reply'**
  String get chatDmCancelReply;

  /// No description provided for @chatDmReact.
  ///
  /// In en, this message translates to:
  /// **'Add emoji reaction'**
  String get chatDmReact;

  /// No description provided for @chatDmSend.
  ///
  /// In en, this message translates to:
  /// **'Send direct message'**
  String get chatDmSend;

  /// No description provided for @chatSend.
  ///
  /// In en, this message translates to:
  /// **'Send message'**
  String get chatSend;

  /// No description provided for @chatDmLoadOlder.
  ///
  /// In en, this message translates to:
  /// **'Load older messages'**
  String get chatDmLoadOlder;

  /// No description provided for @chatMessageHint.
  ///
  /// In en, this message translates to:
  /// **'Type a message...'**
  String get chatMessageHint;

  /// No description provided for @chatPin.
  ///
  /// In en, this message translates to:
  /// **'Pin'**
  String get chatPin;

  /// No description provided for @chatUnpin.
  ///
  /// In en, this message translates to:
  /// **'Unpin'**
  String get chatUnpin;

  /// No description provided for @chatReply.
  ///
  /// In en, this message translates to:
  /// **'Reply'**
  String get chatReply;

  /// No description provided for @chatReplyingTo.
  ///
  /// In en, this message translates to:
  /// **'Replying to'**
  String get chatReplyingTo;

  /// No description provided for @chatCancelReply.
  ///
  /// In en, this message translates to:
  /// **'Cancel reply'**
  String get chatCancelReply;

  /// No description provided for @chatEditMessage.
  ///
  /// In en, this message translates to:
  /// **'Edit message'**
  String get chatEditMessage;

  /// No description provided for @chatDeleteMessage.
  ///
  /// In en, this message translates to:
  /// **'Delete message'**
  String get chatDeleteMessage;

  /// No description provided for @chatDeleteMessageBody.
  ///
  /// In en, this message translates to:
  /// **'This message will be removed from the channel.'**
  String get chatDeleteMessageBody;

  /// No description provided for @chatDeleteDirectMessageBody.
  ///
  /// In en, this message translates to:
  /// **'Delete this message from the conversation for both participants?'**
  String get chatDeleteDirectMessageBody;

  /// No description provided for @chatMessageUpdated.
  ///
  /// In en, this message translates to:
  /// **'Message updated'**
  String get chatMessageUpdated;

  /// No description provided for @chatMessageDeleted.
  ///
  /// In en, this message translates to:
  /// **'Message deleted'**
  String get chatMessageDeleted;

  /// No description provided for @chatDeletedMessage.
  ///
  /// In en, this message translates to:
  /// **'Message deleted'**
  String get chatDeletedMessage;

  /// No description provided for @chatEdited.
  ///
  /// In en, this message translates to:
  /// **'edited'**
  String get chatEdited;

  /// No description provided for @chatUploadAttachment.
  ///
  /// In en, this message translates to:
  /// **'Upload attachment'**
  String get chatUploadAttachment;

  /// No description provided for @chatAttachmentCount.
  ///
  /// In en, this message translates to:
  /// **'Each message can have up to 32 attachments.'**
  String get chatAttachmentCount;

  /// No description provided for @chatAttachmentEmpty.
  ///
  /// In en, this message translates to:
  /// **'Choose a non-empty attachment.'**
  String get chatAttachmentEmpty;

  /// No description provided for @chatAttachmentReselect.
  ///
  /// In en, this message translates to:
  /// **'Upload failed. Select this attachment again.'**
  String get chatAttachmentReselect;

  /// No description provided for @feedEmpty.
  ///
  /// In en, this message translates to:
  /// **'No posts yet'**
  String get feedEmpty;

  /// No description provided for @feedLoading.
  ///
  /// In en, this message translates to:
  /// **'Loading...'**
  String get feedLoading;

  /// No description provided for @feedRefresh.
  ///
  /// In en, this message translates to:
  /// **'Pull to refresh'**
  String get feedRefresh;

  /// No description provided for @feedBackToTop.
  ///
  /// In en, this message translates to:
  /// **'Back to top · Refresh'**
  String get feedBackToTop;

  /// No description provided for @motionReadingProgress.
  ///
  /// In en, this message translates to:
  /// **'Reading progress'**
  String get motionReadingProgress;

  /// No description provided for @composePlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Share something...'**
  String get composePlaceholder;

  /// No description provided for @composePublish.
  ///
  /// In en, this message translates to:
  /// **'Publish'**
  String get composePublish;

  /// No description provided for @composeMedia.
  ///
  /// In en, this message translates to:
  /// **'Add image'**
  String get composeMedia;

  /// No description provided for @composeVideo.
  ///
  /// In en, this message translates to:
  /// **'Add video'**
  String get composeVideo;

  /// No description provided for @composeMediaLimit.
  ///
  /// In en, this message translates to:
  /// **'You can add up to 4 attachments per post.'**
  String get composeMediaLimit;

  /// No description provided for @composeMediaSize.
  ///
  /// In en, this message translates to:
  /// **'Each attachment must be 500 MiB or smaller.'**
  String get composeMediaSize;

  /// No description provided for @composePublishUnconfirmed.
  ///
  /// In en, this message translates to:
  /// **'Could not confirm publication. Your draft is still open. Check whether it was published before trying again.'**
  String get composePublishUnconfirmed;

  /// No description provided for @composeMediaRetry.
  ///
  /// In en, this message translates to:
  /// **'The upload session expired. Select the remaining attachments again.'**
  String get composeMediaRetry;

  /// No description provided for @mediaCopyVideoLink.
  ///
  /// In en, this message translates to:
  /// **'Copy video link'**
  String get mediaCopyVideoLink;

  /// No description provided for @mediaOpenVideoInBrowser.
  ///
  /// In en, this message translates to:
  /// **'Play in browser'**
  String get mediaOpenVideoInBrowser;

  /// No description provided for @mediaVideoOpenFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not open the browser. Copy the video link instead.'**
  String get mediaVideoOpenFailed;

  /// No description provided for @mediaOpenVideo.
  ///
  /// In en, this message translates to:
  /// **'Show video player'**
  String get mediaOpenVideo;

  /// No description provided for @mediaCloseVideo.
  ///
  /// In en, this message translates to:
  /// **'Hide video player'**
  String get mediaCloseVideo;

  /// No description provided for @mediaVideoLinkCopied.
  ///
  /// In en, this message translates to:
  /// **'Video link copied.'**
  String get mediaVideoLinkCopied;

  /// No description provided for @composeMediaVisibilityLocked.
  ///
  /// In en, this message translates to:
  /// **'Remove the attachments to change whether the post is public.'**
  String get composeMediaVisibilityLocked;

  /// No description provided for @composeMediaInUse.
  ///
  /// In en, this message translates to:
  /// **'This attachment is still in use.'**
  String get composeMediaInUse;

  /// No description provided for @composeImageDescription.
  ///
  /// In en, this message translates to:
  /// **'Generate image description and topics'**
  String get composeImageDescription;

  /// No description provided for @composeImageSuggestions.
  ///
  /// In en, this message translates to:
  /// **'Image description and topics'**
  String get composeImageSuggestions;

  /// No description provided for @composeImageAltText.
  ///
  /// In en, this message translates to:
  /// **'Image alt text'**
  String get composeImageAltText;

  /// No description provided for @composeImageAltInvalid.
  ///
  /// In en, this message translates to:
  /// **'Use one line of text, up to 500 bytes.'**
  String get composeImageAltInvalid;

  /// No description provided for @composeImageTopics.
  ///
  /// In en, this message translates to:
  /// **'Suggested topics'**
  String get composeImageTopics;

  /// No description provided for @composeImageTopicsLimit.
  ///
  /// In en, this message translates to:
  /// **'The draft has room for {count} more topics.'**
  String composeImageTopicsLimit({required String count});

  /// No description provided for @composeImageApply.
  ///
  /// In en, this message translates to:
  /// **'Apply to draft'**
  String get composeImageApply;

  /// No description provided for @composeLocation.
  ///
  /// In en, this message translates to:
  /// **'Location'**
  String get composeLocation;

  /// No description provided for @composeLocationHint.
  ///
  /// In en, this message translates to:
  /// **'Add a place'**
  String get composeLocationHint;

  /// No description provided for @composeTags.
  ///
  /// In en, this message translates to:
  /// **'Tags'**
  String get composeTags;

  /// No description provided for @composeTagsHint.
  ///
  /// In en, this message translates to:
  /// **'Separate with commas; #tags in the text are included'**
  String get composeTagsHint;

  /// No description provided for @commonCancel.
  ///
  /// In en, this message translates to:
  /// **'Cancel'**
  String get commonCancel;

  /// No description provided for @commonClose.
  ///
  /// In en, this message translates to:
  /// **'Close'**
  String get commonClose;

  /// No description provided for @commonConfirm.
  ///
  /// In en, this message translates to:
  /// **'Confirm'**
  String get commonConfirm;

  /// No description provided for @commonSave.
  ///
  /// In en, this message translates to:
  /// **'Save'**
  String get commonSave;

  /// No description provided for @commonEdit.
  ///
  /// In en, this message translates to:
  /// **'Edit'**
  String get commonEdit;

  /// No description provided for @commonDelete.
  ///
  /// In en, this message translates to:
  /// **'Delete'**
  String get commonDelete;

  /// No description provided for @commonShare.
  ///
  /// In en, this message translates to:
  /// **'Share'**
  String get commonShare;

  /// No description provided for @commonLike.
  ///
  /// In en, this message translates to:
  /// **'Like'**
  String get commonLike;

  /// No description provided for @commonUnlike.
  ///
  /// In en, this message translates to:
  /// **'Unlike'**
  String get commonUnlike;

  /// No description provided for @postCommentReply.
  ///
  /// In en, this message translates to:
  /// **'Reply to comment'**
  String get postCommentReply;

  /// No description provided for @postCommentReplySent.
  ///
  /// In en, this message translates to:
  /// **'Reply sent'**
  String get postCommentReplySent;

  /// No description provided for @postCommentDeleteTitle.
  ///
  /// In en, this message translates to:
  /// **'Delete this comment?'**
  String get postCommentDeleteTitle;

  /// No description provided for @postCommentDeleteBody.
  ///
  /// In en, this message translates to:
  /// **'This cannot be undone. Other people’s replies will remain.'**
  String get postCommentDeleteBody;

  /// No description provided for @commonComment.
  ///
  /// In en, this message translates to:
  /// **'Comment'**
  String get commonComment;

  /// No description provided for @commonBookmark.
  ///
  /// In en, this message translates to:
  /// **'Bookmark'**
  String get commonBookmark;

  /// No description provided for @commonUnbookmark.
  ///
  /// In en, this message translates to:
  /// **'Remove bookmark'**
  String get commonUnbookmark;

  /// No description provided for @commonReport.
  ///
  /// In en, this message translates to:
  /// **'Report'**
  String get commonReport;

  /// No description provided for @commonMore.
  ///
  /// In en, this message translates to:
  /// **'More'**
  String get commonMore;

  /// No description provided for @commonFollow.
  ///
  /// In en, this message translates to:
  /// **'Follow'**
  String get commonFollow;

  /// No description provided for @commonUnfollow.
  ///
  /// In en, this message translates to:
  /// **'Unfollow'**
  String get commonUnfollow;

  /// No description provided for @commonSearch.
  ///
  /// In en, this message translates to:
  /// **'Search'**
  String get commonSearch;

  /// No description provided for @commonSettings.
  ///
  /// In en, this message translates to:
  /// **'Settings'**
  String get commonSettings;

  /// No description provided for @commonTheme.
  ///
  /// In en, this message translates to:
  /// **'Theme'**
  String get commonTheme;

  /// No description provided for @commonLanguage.
  ///
  /// In en, this message translates to:
  /// **'Language'**
  String get commonLanguage;

  /// No description provided for @commonLoading.
  ///
  /// In en, this message translates to:
  /// **'Loading'**
  String get commonLoading;

  /// No description provided for @commonError.
  ///
  /// In en, this message translates to:
  /// **'Error'**
  String get commonError;

  /// No description provided for @commonRetry.
  ///
  /// In en, this message translates to:
  /// **'Retry'**
  String get commonRetry;

  /// No description provided for @commonNetworkError.
  ///
  /// In en, this message translates to:
  /// **'Network error'**
  String get commonNetworkError;

  /// No description provided for @commonCopy.
  ///
  /// In en, this message translates to:
  /// **'Copy'**
  String get commonCopy;

  /// No description provided for @commonDone.
  ///
  /// In en, this message translates to:
  /// **'Done'**
  String get commonDone;

  /// No description provided for @commonBack.
  ///
  /// In en, this message translates to:
  /// **'Back'**
  String get commonBack;

  /// No description provided for @errorConnection.
  ///
  /// In en, this message translates to:
  /// **'Cannot connect to the service. Start the backend entry and try again.'**
  String get errorConnection;

  /// No description provided for @errorUnauthorized.
  ///
  /// In en, this message translates to:
  /// **'Session expired. Please sign in again.'**
  String get errorUnauthorized;

  /// No description provided for @errorForbidden.
  ///
  /// In en, this message translates to:
  /// **'You do not have permission to do this.'**
  String get errorForbidden;

  /// No description provided for @errorNotFound.
  ///
  /// In en, this message translates to:
  /// **'This content does not exist or was removed.'**
  String get errorNotFound;

  /// No description provided for @errorValidation.
  ///
  /// In en, this message translates to:
  /// **'Please check your input and try again.'**
  String get errorValidation;

  /// No description provided for @errorGeneric.
  ///
  /// In en, this message translates to:
  /// **'Something went wrong. Please try again later.'**
  String get errorGeneric;

  /// No description provided for @errorTimeout.
  ///
  /// In en, this message translates to:
  /// **'Request timed out. Check your network and try again.'**
  String get errorTimeout;

  /// No description provided for @commonSuccess.
  ///
  /// In en, this message translates to:
  /// **'Success'**
  String get commonSuccess;

  /// No description provided for @commonCreate.
  ///
  /// In en, this message translates to:
  /// **'Create'**
  String get commonCreate;

  /// No description provided for @commonPost.
  ///
  /// In en, this message translates to:
  /// **'Post'**
  String get commonPost;

  /// No description provided for @commonDetails.
  ///
  /// In en, this message translates to:
  /// **'Details'**
  String get commonDetails;

  /// No description provided for @commonAll.
  ///
  /// In en, this message translates to:
  /// **'All'**
  String get commonAll;

  /// No description provided for @commonUnread.
  ///
  /// In en, this message translates to:
  /// **'Unread'**
  String get commonUnread;

  /// No description provided for @commonCurrent.
  ///
  /// In en, this message translates to:
  /// **'Current'**
  String get commonCurrent;

  /// No description provided for @commonPublic.
  ///
  /// In en, this message translates to:
  /// **'Public'**
  String get commonPublic;

  /// No description provided for @commonFollowersOnly.
  ///
  /// In en, this message translates to:
  /// **'Followers'**
  String get commonFollowersOnly;

  /// No description provided for @commonMentionedOnly.
  ///
  /// In en, this message translates to:
  /// **'Mentioned'**
  String get commonMentionedOnly;

  /// No description provided for @commonPrivate.
  ///
  /// In en, this message translates to:
  /// **'Private'**
  String get commonPrivate;

  /// No description provided for @commonReason.
  ///
  /// In en, this message translates to:
  /// **'Reason'**
  String get commonReason;

  /// No description provided for @commonSubmit.
  ///
  /// In en, this message translates to:
  /// **'Submit'**
  String get commonSubmit;

  /// No description provided for @commonRestore.
  ///
  /// In en, this message translates to:
  /// **'Restore'**
  String get commonRestore;

  /// No description provided for @commonMarkRead.
  ///
  /// In en, this message translates to:
  /// **'Mark read'**
  String get commonMarkRead;

  /// No description provided for @commonMarkUnread.
  ///
  /// In en, this message translates to:
  /// **'Mark unread'**
  String get commonMarkUnread;

  /// No description provided for @commonPrevious.
  ///
  /// In en, this message translates to:
  /// **'Previous'**
  String get commonPrevious;

  /// No description provided for @commonNext.
  ///
  /// In en, this message translates to:
  /// **'Next'**
  String get commonNext;

  /// No description provided for @mediaOpen.
  ///
  /// In en, this message translates to:
  /// **'Open media'**
  String get mediaOpen;

  /// No description provided for @mediaDownload.
  ///
  /// In en, this message translates to:
  /// **'Download attachment'**
  String get mediaDownload;

  /// No description provided for @mediaCancelDownload.
  ///
  /// In en, this message translates to:
  /// **'Cancel download'**
  String get mediaCancelDownload;

  /// No description provided for @mediaDownloadFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not download attachment.'**
  String get mediaDownloadFailed;

  /// No description provided for @mediaLightboxTitle.
  ///
  /// In en, this message translates to:
  /// **'Media preview'**
  String get mediaLightboxTitle;

  /// No description provided for @themeMode.
  ///
  /// In en, this message translates to:
  /// **'Color mode'**
  String get themeMode;

  /// No description provided for @themeColor.
  ///
  /// In en, this message translates to:
  /// **'Theme color'**
  String get themeColor;

  /// No description provided for @themeColorPink.
  ///
  /// In en, this message translates to:
  /// **'Pink'**
  String get themeColorPink;

  /// No description provided for @themeGlass.
  ///
  /// In en, this message translates to:
  /// **'Liquid glass'**
  String get themeGlass;

  /// No description provided for @themeGlassStandard.
  ///
  /// In en, this message translates to:
  /// **'Lively & clear'**
  String get themeGlassStandard;

  /// No description provided for @themeGlassSubtle.
  ///
  /// In en, this message translates to:
  /// **'Soft & subtle'**
  String get themeGlassSubtle;

  /// No description provided for @themeColorBlue.
  ///
  /// In en, this message translates to:
  /// **'Blue'**
  String get themeColorBlue;

  /// No description provided for @themeColorGreen.
  ///
  /// In en, this message translates to:
  /// **'Green'**
  String get themeColorGreen;

  /// No description provided for @themeColorAmber.
  ///
  /// In en, this message translates to:
  /// **'Amber'**
  String get themeColorAmber;

  /// No description provided for @themeColorViolet.
  ///
  /// In en, this message translates to:
  /// **'Violet'**
  String get themeColorViolet;

  /// No description provided for @themeColorTeal.
  ///
  /// In en, this message translates to:
  /// **'Teal'**
  String get themeColorTeal;

  /// No description provided for @settingsOptionSystem.
  ///
  /// In en, this message translates to:
  /// **'System'**
  String get settingsOptionSystem;

  /// No description provided for @settingsOptionLight.
  ///
  /// In en, this message translates to:
  /// **'Light'**
  String get settingsOptionLight;

  /// No description provided for @settingsOptionDark.
  ///
  /// In en, this message translates to:
  /// **'Dark'**
  String get settingsOptionDark;

  /// No description provided for @settingsOptionZh.
  ///
  /// In en, this message translates to:
  /// **'Chinese'**
  String get settingsOptionZh;

  /// No description provided for @settingsOptionEn.
  ///
  /// In en, this message translates to:
  /// **'English'**
  String get settingsOptionEn;

  /// No description provided for @settingsSectionAppearance.
  ///
  /// In en, this message translates to:
  /// **'Appearance'**
  String get settingsSectionAppearance;

  /// No description provided for @settingsSectionAccount.
  ///
  /// In en, this message translates to:
  /// **'Account surfaces'**
  String get settingsSectionAccount;

  /// No description provided for @settingsSectionPrivacy.
  ///
  /// In en, this message translates to:
  /// **'Account & Privacy'**
  String get settingsSectionPrivacy;

  /// No description provided for @settingsSectionNotifications.
  ///
  /// In en, this message translates to:
  /// **'Notifications'**
  String get settingsSectionNotifications;

  /// No description provided for @settingsSectionSentiment.
  ///
  /// In en, this message translates to:
  /// **'SentimentFlow'**
  String get settingsSectionSentiment;

  /// No description provided for @settingsSectionSecurity.
  ///
  /// In en, this message translates to:
  /// **'Security'**
  String get settingsSectionSecurity;

  /// No description provided for @settingsSectionEndpoint.
  ///
  /// In en, this message translates to:
  /// **'Server endpoint'**
  String get settingsSectionEndpoint;

  /// No description provided for @settingsAppearanceTitle.
  ///
  /// In en, this message translates to:
  /// **'Appearance'**
  String get settingsAppearanceTitle;

  /// No description provided for @settingsAppearanceWorkspace.
  ///
  /// In en, this message translates to:
  /// **'Appearance workspace'**
  String get settingsAppearanceWorkspace;

  /// No description provided for @settingsAppearanceCompact.
  ///
  /// In en, this message translates to:
  /// **'Compact mode'**
  String get settingsAppearanceCompact;

  /// No description provided for @settingsAppearanceCompactHint.
  ///
  /// In en, this message translates to:
  /// **'Use tighter spacing for interface controls.'**
  String get settingsAppearanceCompactHint;

  /// No description provided for @settingsAppearanceFontSize.
  ///
  /// In en, this message translates to:
  /// **'Text size'**
  String get settingsAppearanceFontSize;

  /// No description provided for @settingsAppearanceFontSizeHint.
  ///
  /// In en, this message translates to:
  /// **'Adjust reading scale across timelines and pages.'**
  String get settingsAppearanceFontSizeHint;

  /// No description provided for @settingsAppearanceFontSizeSmall.
  ///
  /// In en, this message translates to:
  /// **'Compact'**
  String get settingsAppearanceFontSizeSmall;

  /// No description provided for @settingsAppearanceFontSizeNormal.
  ///
  /// In en, this message translates to:
  /// **'Default'**
  String get settingsAppearanceFontSizeNormal;

  /// No description provided for @settingsAppearanceFontSizeLarge.
  ///
  /// In en, this message translates to:
  /// **'Large'**
  String get settingsAppearanceFontSizeLarge;

  /// No description provided for @settingsAppearanceHighContrast.
  ///
  /// In en, this message translates to:
  /// **'High contrast'**
  String get settingsAppearanceHighContrast;

  /// No description provided for @settingsAccountProfile.
  ///
  /// In en, this message translates to:
  /// **'Profile'**
  String get settingsAccountProfile;

  /// No description provided for @settingsAccountEditProfile.
  ///
  /// In en, this message translates to:
  /// **'Edit profile'**
  String get settingsAccountEditProfile;

  /// No description provided for @settingsAccountGroups.
  ///
  /// In en, this message translates to:
  /// **'Groups'**
  String get settingsAccountGroups;

  /// No description provided for @settingsAccountMyPosts.
  ///
  /// In en, this message translates to:
  /// **'My posts'**
  String get settingsAccountMyPosts;

  /// No description provided for @settingsAccountPersonalAnalysis.
  ///
  /// In en, this message translates to:
  /// **'Personal analysis'**
  String get settingsAccountPersonalAnalysis;

  /// No description provided for @settingsAccountDataAnalysis.
  ///
  /// In en, this message translates to:
  /// **'Data analysis'**
  String get settingsAccountDataAnalysis;

  /// No description provided for @settingsSectionContent.
  ///
  /// In en, this message translates to:
  /// **'Content'**
  String get settingsSectionContent;

  /// No description provided for @settingsSectionTools.
  ///
  /// In en, this message translates to:
  /// **'Tools & settings'**
  String get settingsSectionTools;

  /// No description provided for @settingsSectionAi.
  ///
  /// In en, this message translates to:
  /// **'AI assistants'**
  String get settingsSectionAi;

  /// No description provided for @settingsAccountLikedPosts.
  ///
  /// In en, this message translates to:
  /// **'Liked posts'**
  String get settingsAccountLikedPosts;

  /// No description provided for @settingsAccountBookmarks.
  ///
  /// In en, this message translates to:
  /// **'Bookmarks'**
  String get settingsAccountBookmarks;

  /// No description provided for @settingsAccountPro.
  ///
  /// In en, this message translates to:
  /// **'NekoTribe Pro'**
  String get settingsAccountPro;

  /// No description provided for @accountResourcesTitle.
  ///
  /// In en, this message translates to:
  /// **'Resources and data'**
  String get accountResourcesTitle;

  /// No description provided for @accountResourcesAiTitle.
  ///
  /// In en, this message translates to:
  /// **'AI usage'**
  String get accountResourcesAiTitle;

  /// No description provided for @accountResourcesQuota.
  ///
  /// In en, this message translates to:
  /// **'AI quota'**
  String get accountResourcesQuota;

  /// No description provided for @accountResourcesQuotaValue.
  ///
  /// In en, this message translates to:
  /// **'{used} / {limit} units per {seconds} s'**
  String accountResourcesQuotaValue({
    required String limit,
    required String seconds,
    required String used,
  });

  /// No description provided for @accountResourcesUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Temporarily unavailable'**
  String get accountResourcesUnavailable;

  /// No description provided for @accountResourcesMedia.
  ///
  /// In en, this message translates to:
  /// **'Uploaded media'**
  String get accountResourcesMedia;

  /// No description provided for @accountResourcesMediaValue.
  ///
  /// In en, this message translates to:
  /// **'{files} files · {bytes} bytes'**
  String accountResourcesMediaValue({
    required String bytes,
    required String files,
  });

  /// No description provided for @accountResourcesHistory.
  ///
  /// In en, this message translates to:
  /// **'AI conversations'**
  String get accountResourcesHistory;

  /// No description provided for @accountResourcesExport.
  ///
  /// In en, this message translates to:
  /// **'Export personal data'**
  String get accountResourcesExport;

  /// No description provided for @accountResourcesExportDescription.
  ///
  /// In en, this message translates to:
  /// **'Download your posts and visible bookmark references.'**
  String get accountResourcesExportDescription;

  /// No description provided for @accountResourcesExportFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not download the export.'**
  String get accountResourcesExportFailed;

  /// No description provided for @settingsAccountBilling.
  ///
  /// In en, this message translates to:
  /// **'Billing'**
  String get settingsAccountBilling;

  /// No description provided for @profileSaved.
  ///
  /// In en, this message translates to:
  /// **'Profile saved'**
  String get profileSaved;

  /// No description provided for @profileDisplayName.
  ///
  /// In en, this message translates to:
  /// **'Display name'**
  String get profileDisplayName;

  /// No description provided for @profileBio.
  ///
  /// In en, this message translates to:
  /// **'Bio'**
  String get profileBio;

  /// No description provided for @profileLocation.
  ///
  /// In en, this message translates to:
  /// **'Location'**
  String get profileLocation;

  /// No description provided for @profileWebsite.
  ///
  /// In en, this message translates to:
  /// **'Website'**
  String get profileWebsite;

  /// No description provided for @profilePhone.
  ///
  /// In en, this message translates to:
  /// **'Phone'**
  String get profilePhone;

  /// No description provided for @profileBirthDate.
  ///
  /// In en, this message translates to:
  /// **'Birth date'**
  String get profileBirthDate;

  /// No description provided for @profileBirthDateInvalid.
  ///
  /// In en, this message translates to:
  /// **'Enter a valid date in YYYY-MM-DD format.'**
  String get profileBirthDateInvalid;

  /// No description provided for @profileSessionChanged.
  ///
  /// In en, this message translates to:
  /// **'Your session changed. Reopen the profile editor.'**
  String get profileSessionChanged;

  /// No description provided for @profileChangeAvatar.
  ///
  /// In en, this message translates to:
  /// **'Change avatar'**
  String get profileChangeAvatar;

  /// No description provided for @profileAvatarUpdated.
  ///
  /// In en, this message translates to:
  /// **'Avatar updated'**
  String get profileAvatarUpdated;

  /// No description provided for @settingsPrivacyLoginAlerts.
  ///
  /// In en, this message translates to:
  /// **'Login alerts'**
  String get settingsPrivacyLoginAlerts;

  /// No description provided for @settingsPrivacyShowOnlineStatus.
  ///
  /// In en, this message translates to:
  /// **'Show online status'**
  String get settingsPrivacyShowOnlineStatus;

  /// No description provided for @settingsPrivacyAllowDmStrangers.
  ///
  /// In en, this message translates to:
  /// **'Allow DMs from strangers'**
  String get settingsPrivacyAllowDmStrangers;

  /// No description provided for @settingsPrivacyProfileVisibility.
  ///
  /// In en, this message translates to:
  /// **'Profile visibility'**
  String get settingsPrivacyProfileVisibility;

  /// No description provided for @settingsNotificationsPush.
  ///
  /// In en, this message translates to:
  /// **'Push notifications'**
  String get settingsNotificationsPush;

  /// No description provided for @settingsNotificationsEmail.
  ///
  /// In en, this message translates to:
  /// **'Email notifications'**
  String get settingsNotificationsEmail;

  /// No description provided for @settingsSentimentEnable.
  ///
  /// In en, this message translates to:
  /// **'Enable AI sentiment'**
  String get settingsSentimentEnable;

  /// No description provided for @settingsSentimentProbabilities.
  ///
  /// In en, this message translates to:
  /// **'Return probabilities'**
  String get settingsSentimentProbabilities;

  /// No description provided for @settingsSentimentMetadata.
  ///
  /// In en, this message translates to:
  /// **'Include metadata'**
  String get settingsSentimentMetadata;

  /// No description provided for @settingsSentimentModel.
  ///
  /// In en, this message translates to:
  /// **'Default model'**
  String get settingsSentimentModel;

  /// No description provided for @settingsSentimentTopK.
  ///
  /// In en, this message translates to:
  /// **'Top-K results'**
  String get settingsSentimentTopK;

  /// No description provided for @settingsSentimentRuntimeReady.
  ///
  /// In en, this message translates to:
  /// **'SentimentFlow connected'**
  String get settingsSentimentRuntimeReady;

  /// No description provided for @settingsSecuritySecurity.
  ///
  /// In en, this message translates to:
  /// **'Security'**
  String get settingsSecuritySecurity;

  /// No description provided for @settingsSecuritySessions.
  ///
  /// In en, this message translates to:
  /// **'Sessions'**
  String get settingsSecuritySessions;

  /// No description provided for @settingsSecurityStatements.
  ///
  /// In en, this message translates to:
  /// **'Account statements'**
  String get settingsSecurityStatements;

  /// No description provided for @feedTabRecommended.
  ///
  /// In en, this message translates to:
  /// **'Recommended'**
  String get feedTabRecommended;

  /// No description provided for @feedTabFollowing.
  ///
  /// In en, this message translates to:
  /// **'Following'**
  String get feedTabFollowing;

  /// No description provided for @feedTabTrending.
  ///
  /// In en, this message translates to:
  /// **'Trending'**
  String get feedTabTrending;

  /// No description provided for @feedTabGroups.
  ///
  /// In en, this message translates to:
  /// **'Group activity'**
  String get feedTabGroups;

  /// No description provided for @feedRecommendedExplanation.
  ///
  /// In en, this message translates to:
  /// **'Recommendations use who you follow, tags from posts you liked or saved in the past 30 days, recency, and your feedback.'**
  String get feedRecommendedExplanation;

  /// No description provided for @feedRecommendedInfoTitle.
  ///
  /// In en, this message translates to:
  /// **'About recommendations'**
  String get feedRecommendedInfoTitle;

  /// No description provided for @postShowMore.
  ///
  /// In en, this message translates to:
  /// **'Show more'**
  String get postShowMore;

  /// No description provided for @postShowLess.
  ///
  /// In en, this message translates to:
  /// **'Show less'**
  String get postShowLess;

  /// No description provided for @commonLinkCopied.
  ///
  /// In en, this message translates to:
  /// **'Link copied'**
  String get commonLinkCopied;

  /// No description provided for @feedGroupsAuthRequired.
  ///
  /// In en, this message translates to:
  /// **'Sign in to see activity from your groups.'**
  String get feedGroupsAuthRequired;

  /// No description provided for @feedLoadMore.
  ///
  /// In en, this message translates to:
  /// **'Load more'**
  String get feedLoadMore;

  /// No description provided for @feedFollowingAuthRequired.
  ///
  /// In en, this message translates to:
  /// **'Sign in to see posts from people you follow.'**
  String get feedFollowingAuthRequired;

  /// No description provided for @postTitle.
  ///
  /// In en, this message translates to:
  /// **'Post'**
  String get postTitle;

  /// No description provided for @tagAnalyticsTitle.
  ///
  /// In en, this message translates to:
  /// **'Topic statistics'**
  String get tagAnalyticsTitle;

  /// No description provided for @tagAnalyticsPosts.
  ///
  /// In en, this message translates to:
  /// **'Posts'**
  String get tagAnalyticsPosts;

  /// No description provided for @tagAnalyticsAuthors.
  ///
  /// In en, this message translates to:
  /// **'Authors'**
  String get tagAnalyticsAuthors;

  /// No description provided for @tagAnalyticsViews.
  ///
  /// In en, this message translates to:
  /// **'Views'**
  String get tagAnalyticsViews;

  /// No description provided for @tagAnalyticsLikes.
  ///
  /// In en, this message translates to:
  /// **'Likes'**
  String get tagAnalyticsLikes;

  /// No description provided for @tagAnalyticsEngagement.
  ///
  /// In en, this message translates to:
  /// **'Average engagement'**
  String get tagAnalyticsEngagement;

  /// No description provided for @tagAnalyticsRetry.
  ///
  /// In en, this message translates to:
  /// **'Retry loading topic statistics'**
  String get tagAnalyticsRetry;

  /// No description provided for @postEditTitle.
  ///
  /// In en, this message translates to:
  /// **'Edit post'**
  String get postEditTitle;

  /// No description provided for @postEditUnconfirmed.
  ///
  /// In en, this message translates to:
  /// **'Could not confirm the edit was saved. Your edits are still open. Check the post before trying again.'**
  String get postEditUnconfirmed;

  /// No description provided for @postEditLanguageJa.
  ///
  /// In en, this message translates to:
  /// **'Japanese'**
  String get postEditLanguageJa;

  /// No description provided for @postEditLanguageKo.
  ///
  /// In en, this message translates to:
  /// **'Korean'**
  String get postEditLanguageKo;

  /// No description provided for @postEditSessionChanged.
  ///
  /// In en, this message translates to:
  /// **'Your session changed. Reopen the editor from the post.'**
  String get postEditSessionChanged;

  /// No description provided for @postEditKeepAttachments.
  ///
  /// In en, this message translates to:
  /// **'Attachments to keep'**
  String get postEditKeepAttachments;

  /// No description provided for @postEditAttachment.
  ///
  /// In en, this message translates to:
  /// **'Attachment'**
  String get postEditAttachment;

  /// No description provided for @postPublishWithAttachmentRemoval.
  ///
  /// In en, this message translates to:
  /// **'Remove private attachments and make public?'**
  String get postPublishWithAttachmentRemoval;

  /// No description provided for @postPublishAttachmentRemovalNotice.
  ///
  /// In en, this message translates to:
  /// **'Only public attachments will remain on this post.'**
  String get postPublishAttachmentRemovalNotice;

  /// No description provided for @postContent.
  ///
  /// In en, this message translates to:
  /// **'Content'**
  String get postContent;

  /// No description provided for @postVisibility.
  ///
  /// In en, this message translates to:
  /// **'Visibility'**
  String get postVisibility;

  /// No description provided for @postDeleteTitle.
  ///
  /// In en, this message translates to:
  /// **'Delete post'**
  String get postDeleteTitle;

  /// No description provided for @postDeleteBody.
  ///
  /// In en, this message translates to:
  /// **'This post will be removed from NekoTribe.'**
  String get postDeleteBody;

  /// No description provided for @postDeleted.
  ///
  /// In en, this message translates to:
  /// **'Post deleted'**
  String get postDeleted;

  /// No description provided for @postQuoteTitle.
  ///
  /// In en, this message translates to:
  /// **'Quote post'**
  String get postQuoteTitle;

  /// No description provided for @postQuoteHint.
  ///
  /// In en, this message translates to:
  /// **'Add your comment'**
  String get postQuoteHint;

  /// No description provided for @postQuoteMenu.
  ///
  /// In en, this message translates to:
  /// **'Quote'**
  String get postQuoteMenu;

  /// No description provided for @postQuotePosted.
  ///
  /// In en, this message translates to:
  /// **'Quote posted'**
  String get postQuotePosted;

  /// No description provided for @postQuoteUnconfirmed.
  ///
  /// In en, this message translates to:
  /// **'Could not confirm the repost. Refresh to check before trying again.'**
  String get postQuoteUnconfirmed;

  /// No description provided for @postFeedbackSaved.
  ///
  /// In en, this message translates to:
  /// **'Feedback saved. It will apply when you refresh your feed.'**
  String get postFeedbackSaved;

  /// No description provided for @postFeedbackNotInterested.
  ///
  /// In en, this message translates to:
  /// **'Not interested'**
  String get postFeedbackNotInterested;

  /// No description provided for @postFeedbackShowLess.
  ///
  /// In en, this message translates to:
  /// **'See less from this author'**
  String get postFeedbackShowLess;

  /// No description provided for @tweetTimelineHome.
  ///
  /// In en, this message translates to:
  /// **'Home'**
  String get tweetTimelineHome;

  /// No description provided for @tweetTimelineMentions.
  ///
  /// In en, this message translates to:
  /// **'Mentions'**
  String get tweetTimelineMentions;

  /// No description provided for @tweetTimelineBookmarks.
  ///
  /// In en, this message translates to:
  /// **'Bookmarks'**
  String get tweetTimelineBookmarks;

  /// No description provided for @tweetTimelineLikes.
  ///
  /// In en, this message translates to:
  /// **'Likes'**
  String get tweetTimelineLikes;

  /// No description provided for @accountLikesSort.
  ///
  /// In en, this message translates to:
  /// **'Sort liked posts'**
  String get accountLikesSort;

  /// No description provided for @accountLikesSortNewest.
  ///
  /// In en, this message translates to:
  /// **'Recently liked'**
  String get accountLikesSortNewest;

  /// No description provided for @accountLikesSortOldest.
  ///
  /// In en, this message translates to:
  /// **'Earliest liked'**
  String get accountLikesSortOldest;

  /// No description provided for @accountLikesSortPopular.
  ///
  /// In en, this message translates to:
  /// **'Popular posts'**
  String get accountLikesSortPopular;

  /// No description provided for @accountPostsSearch.
  ///
  /// In en, this message translates to:
  /// **'Search my posts'**
  String get accountPostsSearch;

  /// No description provided for @accountPostsClearSearch.
  ///
  /// In en, this message translates to:
  /// **'Clear search'**
  String get accountPostsClearSearch;

  /// No description provided for @accountPostsMore.
  ///
  /// In en, this message translates to:
  /// **'Load more posts'**
  String get accountPostsMore;

  /// No description provided for @accountPostsPublish.
  ///
  /// In en, this message translates to:
  /// **'Publish a post'**
  String get accountPostsPublish;

  /// No description provided for @accountPostsPostStats.
  ///
  /// In en, this message translates to:
  /// **'Post analytics'**
  String get accountPostsPostStats;

  /// No description provided for @accountPostsVisibilityFilter.
  ///
  /// In en, this message translates to:
  /// **'Filter loaded posts by visibility'**
  String get accountPostsVisibilityFilter;

  /// No description provided for @accountPostsVisibilityAll.
  ///
  /// In en, this message translates to:
  /// **'All visibility levels'**
  String get accountPostsVisibilityAll;

  /// No description provided for @accountPostsVisibilityEmpty.
  ///
  /// In en, this message translates to:
  /// **'No matching posts loaded'**
  String get accountPostsVisibilityEmpty;

  /// No description provided for @accountPostsSort.
  ///
  /// In en, this message translates to:
  /// **'Sort my posts'**
  String get accountPostsSort;

  /// No description provided for @accountPostsSortNewest.
  ///
  /// In en, this message translates to:
  /// **'Newest posts'**
  String get accountPostsSortNewest;

  /// No description provided for @accountPostsSortOldest.
  ///
  /// In en, this message translates to:
  /// **'Oldest posts'**
  String get accountPostsSortOldest;

  /// No description provided for @accountPostsSortPopular.
  ///
  /// In en, this message translates to:
  /// **'Popular posts'**
  String get accountPostsSortPopular;

  /// No description provided for @tweetTimelineTrending.
  ///
  /// In en, this message translates to:
  /// **'Trending'**
  String get tweetTimelineTrending;

  /// No description provided for @tweetTimelineUser.
  ///
  /// In en, this message translates to:
  /// **'User posts'**
  String get tweetTimelineUser;

  /// No description provided for @tweetTimelineMine.
  ///
  /// In en, this message translates to:
  /// **'My posts'**
  String get tweetTimelineMine;

  /// No description provided for @reportSubmitted.
  ///
  /// In en, this message translates to:
  /// **'Report submitted'**
  String get reportSubmitted;

  /// No description provided for @reportReasonSpam.
  ///
  /// In en, this message translates to:
  /// **'Spam'**
  String get reportReasonSpam;

  /// No description provided for @reportReasonAbuse.
  ///
  /// In en, this message translates to:
  /// **'Abuse / Harassment'**
  String get reportReasonAbuse;

  /// No description provided for @reportReasonHate.
  ///
  /// In en, this message translates to:
  /// **'Hate speech'**
  String get reportReasonHate;

  /// No description provided for @reportReasonSexual.
  ///
  /// In en, this message translates to:
  /// **'Sexual content'**
  String get reportReasonSexual;

  /// No description provided for @reportReasonViolence.
  ///
  /// In en, this message translates to:
  /// **'Violence'**
  String get reportReasonViolence;

  /// No description provided for @reportReasonMisinformation.
  ///
  /// In en, this message translates to:
  /// **'Misinformation'**
  String get reportReasonMisinformation;

  /// No description provided for @reportReasonCopyright.
  ///
  /// In en, this message translates to:
  /// **'Copyright'**
  String get reportReasonCopyright;

  /// No description provided for @reportReasonOther.
  ///
  /// In en, this message translates to:
  /// **'Other'**
  String get reportReasonOther;

  /// No description provided for @reportDetails.
  ///
  /// In en, this message translates to:
  /// **'Details'**
  String get reportDetails;

  /// No description provided for @profileFollowers.
  ///
  /// In en, this message translates to:
  /// **'Followers'**
  String get profileFollowers;

  /// No description provided for @profileMutualFollowing.
  ///
  /// In en, this message translates to:
  /// **'{count} mutual following'**
  String profileMutualFollowing({required String count});

  /// No description provided for @profileFollowing.
  ///
  /// In en, this message translates to:
  /// **'Following'**
  String get profileFollowing;

  /// No description provided for @profilePosts.
  ///
  /// In en, this message translates to:
  /// **'Posts'**
  String get profilePosts;

  /// No description provided for @profileLikes.
  ///
  /// In en, this message translates to:
  /// **'Likes'**
  String get profileLikes;

  /// No description provided for @profileMessage.
  ///
  /// In en, this message translates to:
  /// **'Message'**
  String get profileMessage;

  /// No description provided for @profileTabPosts.
  ///
  /// In en, this message translates to:
  /// **'Posts'**
  String get profileTabPosts;

  /// No description provided for @profileTabReplies.
  ///
  /// In en, this message translates to:
  /// **'Replies'**
  String get profileTabReplies;

  /// No description provided for @profileTabMedia.
  ///
  /// In en, this message translates to:
  /// **'Media'**
  String get profileTabMedia;

  /// No description provided for @profileEditProfile.
  ///
  /// In en, this message translates to:
  /// **'Edit profile'**
  String get profileEditProfile;

  /// No description provided for @profileOnline.
  ///
  /// In en, this message translates to:
  /// **'Online'**
  String get profileOnline;

  /// No description provided for @profileOffline.
  ///
  /// In en, this message translates to:
  /// **'Offline'**
  String get profileOffline;

  /// No description provided for @profilePostsSubtitle.
  ///
  /// In en, this message translates to:
  /// **'{count} posts'**
  String profilePostsSubtitle({required String count});

  /// No description provided for @postStatsReposts.
  ///
  /// In en, this message translates to:
  /// **'Reposts'**
  String get postStatsReposts;

  /// No description provided for @postStatsLikes.
  ///
  /// In en, this message translates to:
  /// **'Likes'**
  String get postStatsLikes;

  /// No description provided for @postStatsComments.
  ///
  /// In en, this message translates to:
  /// **'Comments'**
  String get postStatsComments;

  /// No description provided for @postStatsViews.
  ///
  /// In en, this message translates to:
  /// **'Views'**
  String get postStatsViews;

  /// No description provided for @postReplyPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Post your reply'**
  String get postReplyPlaceholder;

  /// No description provided for @notificationEmpty.
  ///
  /// In en, this message translates to:
  /// **'No notifications'**
  String get notificationEmpty;

  /// No description provided for @notificationDirectUnavailable.
  ///
  /// In en, this message translates to:
  /// **'This conversation is no longer accessible.'**
  String get notificationDirectUnavailable;

  /// No description provided for @notificationInbox.
  ///
  /// In en, this message translates to:
  /// **'Back to notifications'**
  String get notificationInbox;

  /// No description provided for @notificationTrash.
  ///
  /// In en, this message translates to:
  /// **'Deleted notifications'**
  String get notificationTrash;

  /// No description provided for @notificationTrashEmpty.
  ///
  /// In en, this message translates to:
  /// **'No deleted notifications'**
  String get notificationTrashEmpty;

  /// No description provided for @notificationRealtimeUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Live notifications are temporarily unavailable.'**
  String get notificationRealtimeUnavailable;

  /// No description provided for @notificationRealtimeConnecting.
  ///
  /// In en, this message translates to:
  /// **'Connecting to live notifications…'**
  String get notificationRealtimeConnecting;

  /// No description provided for @notificationFilter.
  ///
  /// In en, this message translates to:
  /// **'Filter'**
  String get notificationFilter;

  /// No description provided for @notificationFilterAllTypes.
  ///
  /// In en, this message translates to:
  /// **'All types'**
  String get notificationFilterAllTypes;

  /// No description provided for @notificationFilterFollows.
  ///
  /// In en, this message translates to:
  /// **'Follows'**
  String get notificationFilterFollows;

  /// No description provided for @notificationFilterLikes.
  ///
  /// In en, this message translates to:
  /// **'Likes'**
  String get notificationFilterLikes;

  /// No description provided for @notificationFilterComments.
  ///
  /// In en, this message translates to:
  /// **'Comments'**
  String get notificationFilterComments;

  /// No description provided for @notificationFilterMentions.
  ///
  /// In en, this message translates to:
  /// **'Mentions'**
  String get notificationFilterMentions;

  /// No description provided for @notificationFilterGroups.
  ///
  /// In en, this message translates to:
  /// **'Groups'**
  String get notificationFilterGroups;

  /// No description provided for @notificationFilterSystem.
  ///
  /// In en, this message translates to:
  /// **'System'**
  String get notificationFilterSystem;

  /// No description provided for @notificationTabAll.
  ///
  /// In en, this message translates to:
  /// **'All'**
  String get notificationTabAll;

  /// No description provided for @notificationTabUnread.
  ///
  /// In en, this message translates to:
  /// **'Unread'**
  String get notificationTabUnread;

  /// No description provided for @unreadSummary.
  ///
  /// In en, this message translates to:
  /// **'Unread summary'**
  String get unreadSummary;

  /// No description provided for @unreadChannels.
  ///
  /// In en, this message translates to:
  /// **'Group channels'**
  String get unreadChannels;

  /// No description provided for @unreadInvites.
  ///
  /// In en, this message translates to:
  /// **'Pending group invitations'**
  String get unreadInvites;

  /// No description provided for @unreadModeration.
  ///
  /// In en, this message translates to:
  /// **'Pending moderation cases'**
  String get unreadModeration;

  /// No description provided for @unreadStale.
  ///
  /// In en, this message translates to:
  /// **'Unread summary could not be updated'**
  String get unreadStale;

  /// No description provided for @notificationTabMentions.
  ///
  /// In en, this message translates to:
  /// **'Mentions'**
  String get notificationTabMentions;

  /// No description provided for @notificationTabSystem.
  ///
  /// In en, this message translates to:
  /// **'System'**
  String get notificationTabSystem;

  /// No description provided for @notificationDeviceDetails.
  ///
  /// In en, this message translates to:
  /// **'Device details'**
  String get notificationDeviceDetails;

  /// No description provided for @notificationMarkAllRead.
  ///
  /// In en, this message translates to:
  /// **'Mark all read'**
  String get notificationMarkAllRead;

  /// No description provided for @notificationMarkListedRead.
  ///
  /// In en, this message translates to:
  /// **'Mark listed notifications as read'**
  String get notificationMarkListedRead;

  /// No description provided for @notificationDeleted.
  ///
  /// In en, this message translates to:
  /// **'Deleted'**
  String get notificationDeleted;

  /// No description provided for @chatEmpty.
  ///
  /// In en, this message translates to:
  /// **'No conversations'**
  String get chatEmpty;

  /// No description provided for @chatDirect.
  ///
  /// In en, this message translates to:
  /// **'Direct'**
  String get chatDirect;

  /// No description provided for @chatGroups.
  ///
  /// In en, this message translates to:
  /// **'Groups'**
  String get chatGroups;

  /// No description provided for @chatNoGroups.
  ///
  /// In en, this message translates to:
  /// **'No chat groups'**
  String get chatNoGroups;

  /// No description provided for @chatNoChannels.
  ///
  /// In en, this message translates to:
  /// **'No channels in this group'**
  String get chatNoChannels;

  /// No description provided for @chatMoreGroups.
  ///
  /// In en, this message translates to:
  /// **'Load more groups'**
  String get chatMoreGroups;

  /// No description provided for @chatConversationsPreviousPage.
  ///
  /// In en, this message translates to:
  /// **'Previous page'**
  String get chatConversationsPreviousPage;

  /// No description provided for @chatConversationsNextPage.
  ///
  /// In en, this message translates to:
  /// **'Next page'**
  String get chatConversationsNextPage;

  /// No description provided for @chatChannelContextChanged.
  ///
  /// In en, this message translates to:
  /// **'Your session changed. Reopen the channel list.'**
  String get chatChannelContextChanged;

  /// No description provided for @chatChooseChannel.
  ///
  /// In en, this message translates to:
  /// **'Choose channel'**
  String get chatChooseChannel;

  /// No description provided for @chatCreateChannel.
  ///
  /// In en, this message translates to:
  /// **'Create channel'**
  String get chatCreateChannel;

  /// No description provided for @chatChannelName.
  ///
  /// In en, this message translates to:
  /// **'Channel name'**
  String get chatChannelName;

  /// No description provided for @chatChannelCategory.
  ///
  /// In en, this message translates to:
  /// **'Channel category'**
  String get chatChannelCategory;

  /// No description provided for @chatChannelNameLimit.
  ///
  /// In en, this message translates to:
  /// **'Channel names allow up to 100 UTF-8 bytes.'**
  String get chatChannelNameLimit;

  /// No description provided for @chatChannelCategoryLimit.
  ///
  /// In en, this message translates to:
  /// **'Categories allow up to 50 UTF-8 bytes.'**
  String get chatChannelCategoryLimit;

  /// No description provided for @chatPrivateChannel.
  ///
  /// In en, this message translates to:
  /// **'Private channel'**
  String get chatPrivateChannel;

  /// No description provided for @chatMuted.
  ///
  /// In en, this message translates to:
  /// **'Muted'**
  String get chatMuted;

  /// No description provided for @chatMuteChannel.
  ///
  /// In en, this message translates to:
  /// **'Mute channel'**
  String get chatMuteChannel;

  /// No description provided for @chatUnmuteChannel.
  ///
  /// In en, this message translates to:
  /// **'Unmute channel'**
  String get chatUnmuteChannel;

  /// No description provided for @chatEditChannel.
  ///
  /// In en, this message translates to:
  /// **'Edit channel'**
  String get chatEditChannel;

  /// No description provided for @chatDeleteChannel.
  ///
  /// In en, this message translates to:
  /// **'Delete channel'**
  String get chatDeleteChannel;

  /// No description provided for @chatDeleteChannelBody.
  ///
  /// In en, this message translates to:
  /// **'This channel and its messages will be deleted.'**
  String get chatDeleteChannelBody;

  /// No description provided for @chatMembersChannels.
  ///
  /// In en, this message translates to:
  /// **'{members} members · {channels} channels'**
  String chatMembersChannels({
    required String channels,
    required String members,
  });

  /// No description provided for @chatMembersRefresh.
  ///
  /// In en, this message translates to:
  /// **'Refresh members'**
  String get chatMembersRefresh;

  /// No description provided for @chatMembersEmpty.
  ///
  /// In en, this message translates to:
  /// **'No chat members'**
  String get chatMembersEmpty;

  /// No description provided for @chatMemberOwner.
  ///
  /// In en, this message translates to:
  /// **'Owner'**
  String get chatMemberOwner;

  /// No description provided for @chatMemberAdmin.
  ///
  /// In en, this message translates to:
  /// **'Admin'**
  String get chatMemberAdmin;

  /// No description provided for @chatMemberModerator.
  ///
  /// In en, this message translates to:
  /// **'Moderator'**
  String get chatMemberModerator;

  /// No description provided for @chatMemberSilenced.
  ///
  /// In en, this message translates to:
  /// **'Muted'**
  String get chatMemberSilenced;

  /// No description provided for @chatMemberOnline.
  ///
  /// In en, this message translates to:
  /// **'Online'**
  String get chatMemberOnline;

  /// No description provided for @chatMemberOffline.
  ///
  /// In en, this message translates to:
  /// **'Offline'**
  String get chatMemberOffline;

  /// No description provided for @groupTitle.
  ///
  /// In en, this message translates to:
  /// **'Groups'**
  String get groupTitle;

  /// No description provided for @groupDiscover.
  ///
  /// In en, this message translates to:
  /// **'Discover'**
  String get groupDiscover;

  /// No description provided for @groupPopular.
  ///
  /// In en, this message translates to:
  /// **'Popular'**
  String get groupPopular;

  /// No description provided for @groupSharePost.
  ///
  /// In en, this message translates to:
  /// **'Copy group post link'**
  String get groupSharePost;

  /// No description provided for @groupSummaryUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Could not read this public discussion. Refresh and try again.'**
  String get groupSummaryUnavailable;

  /// No description provided for @groupCommentOrderLabel.
  ///
  /// In en, this message translates to:
  /// **'Sort comments'**
  String get groupCommentOrderLabel;

  /// No description provided for @groupCommentOrderNewest.
  ///
  /// In en, this message translates to:
  /// **'Newest'**
  String get groupCommentOrderNewest;

  /// No description provided for @groupCommentOrderOldest.
  ///
  /// In en, this message translates to:
  /// **'Oldest'**
  String get groupCommentOrderOldest;

  /// No description provided for @groupCommentOrderPopular.
  ///
  /// In en, this message translates to:
  /// **'Popular'**
  String get groupCommentOrderPopular;

  /// No description provided for @groupCommentTooLong.
  ///
  /// In en, this message translates to:
  /// **'Shorten the comment to at most 1,000 bytes.'**
  String get groupCommentTooLong;

  /// No description provided for @groupCommentUnconfirmed.
  ///
  /// In en, this message translates to:
  /// **'Could not confirm the comment. Refresh the comments before retrying.'**
  String get groupCommentUnconfirmed;

  /// No description provided for @groupShareCopied.
  ///
  /// In en, this message translates to:
  /// **'Group post link copied'**
  String get groupShareCopied;

  /// No description provided for @groupShareUnavailable.
  ///
  /// In en, this message translates to:
  /// **'This client has no shareable website address configured.'**
  String get groupShareUnavailable;

  /// No description provided for @groupFilterTitle.
  ///
  /// In en, this message translates to:
  /// **'Filter groups'**
  String get groupFilterTitle;

  /// No description provided for @groupFilterActive.
  ///
  /// In en, this message translates to:
  /// **'Group filters active'**
  String get groupFilterActive;

  /// No description provided for @groupFilterSearch.
  ///
  /// In en, this message translates to:
  /// **'Group name or description'**
  String get groupFilterSearch;

  /// No description provided for @groupFilterAll.
  ///
  /// In en, this message translates to:
  /// **'Any'**
  String get groupFilterAll;

  /// No description provided for @groupFilterClear.
  ///
  /// In en, this message translates to:
  /// **'Clear filters'**
  String get groupFilterClear;

  /// No description provided for @groupFilterApply.
  ///
  /// In en, this message translates to:
  /// **'Apply filters'**
  String get groupFilterApply;

  /// No description provided for @groupFilterEmpty.
  ///
  /// In en, this message translates to:
  /// **'No groups match'**
  String get groupFilterEmpty;

  /// No description provided for @groupMy.
  ///
  /// In en, this message translates to:
  /// **'My Groups'**
  String get groupMy;

  /// No description provided for @groupInvites.
  ///
  /// In en, this message translates to:
  /// **'Invites'**
  String get groupInvites;

  /// No description provided for @groupInvitePreview.
  ///
  /// In en, this message translates to:
  /// **'Preview group invitation'**
  String get groupInvitePreview;

  /// No description provided for @groupInviteInput.
  ///
  /// In en, this message translates to:
  /// **'Enter an invite code or link'**
  String get groupInviteInput;

  /// No description provided for @groupInviteInvalid.
  ///
  /// In en, this message translates to:
  /// **'This invite code or link is invalid.'**
  String get groupInviteInvalid;

  /// No description provided for @groupInvitePending.
  ///
  /// In en, this message translates to:
  /// **'Your request is awaiting approval.'**
  String get groupInvitePending;

  /// No description provided for @groupInviteUnavailable.
  ///
  /// In en, this message translates to:
  /// **'You can’t join this group.'**
  String get groupInviteUnavailable;

  /// No description provided for @groupInviteJoined.
  ///
  /// In en, this message translates to:
  /// **'You’re a member of this group.'**
  String get groupInviteJoined;

  /// No description provided for @groupInviteOpenGroup.
  ///
  /// In en, this message translates to:
  /// **'Open group'**
  String get groupInviteOpenGroup;

  /// No description provided for @groupCreateTitle.
  ///
  /// In en, this message translates to:
  /// **'Create group'**
  String get groupCreateTitle;

  /// No description provided for @groupName.
  ///
  /// In en, this message translates to:
  /// **'Name'**
  String get groupName;

  /// No description provided for @groupSlug.
  ///
  /// In en, this message translates to:
  /// **'Slug'**
  String get groupSlug;

  /// No description provided for @groupDescription.
  ///
  /// In en, this message translates to:
  /// **'Description'**
  String get groupDescription;

  /// No description provided for @groupAvatar.
  ///
  /// In en, this message translates to:
  /// **'Group avatar'**
  String get groupAvatar;

  /// No description provided for @groupAvatarHint.
  ///
  /// In en, this message translates to:
  /// **'Used in lists, chats, and invitations'**
  String get groupAvatarHint;

  /// No description provided for @groupCover.
  ///
  /// In en, this message translates to:
  /// **'Group cover'**
  String get groupCover;

  /// No description provided for @groupCoverHint.
  ///
  /// In en, this message translates to:
  /// **'Upload a wide image for the group page cover'**
  String get groupCoverHint;

  /// No description provided for @groupUploadAvatar.
  ///
  /// In en, this message translates to:
  /// **'Upload group avatar'**
  String get groupUploadAvatar;

  /// No description provided for @groupUploadCover.
  ///
  /// In en, this message translates to:
  /// **'Upload group cover'**
  String get groupUploadCover;

  /// No description provided for @groupPrivacy.
  ///
  /// In en, this message translates to:
  /// **'Privacy'**
  String get groupPrivacy;

  /// No description provided for @groupPrivacyPublic.
  ///
  /// In en, this message translates to:
  /// **'Public'**
  String get groupPrivacyPublic;

  /// No description provided for @groupPrivacyPrivate.
  ///
  /// In en, this message translates to:
  /// **'Private'**
  String get groupPrivacyPrivate;

  /// No description provided for @groupPrivacySecret.
  ///
  /// In en, this message translates to:
  /// **'Secret'**
  String get groupPrivacySecret;

  /// No description provided for @groupCategory.
  ///
  /// In en, this message translates to:
  /// **'Category'**
  String get groupCategory;

  /// No description provided for @groupCategoryTech.
  ///
  /// In en, this message translates to:
  /// **'Tech'**
  String get groupCategoryTech;

  /// No description provided for @groupCategoryGame.
  ///
  /// In en, this message translates to:
  /// **'Games'**
  String get groupCategoryGame;

  /// No description provided for @groupCategoryMusic.
  ///
  /// In en, this message translates to:
  /// **'Music'**
  String get groupCategoryMusic;

  /// No description provided for @groupCategoryArt.
  ///
  /// In en, this message translates to:
  /// **'Art'**
  String get groupCategoryArt;

  /// No description provided for @groupCategoryLife.
  ///
  /// In en, this message translates to:
  /// **'Life'**
  String get groupCategoryLife;

  /// No description provided for @groupCategoryStudy.
  ///
  /// In en, this message translates to:
  /// **'Study'**
  String get groupCategoryStudy;

  /// No description provided for @groupCategoryWork.
  ///
  /// In en, this message translates to:
  /// **'Work'**
  String get groupCategoryWork;

  /// No description provided for @groupCategoryOther.
  ///
  /// In en, this message translates to:
  /// **'Other'**
  String get groupCategoryOther;

  /// No description provided for @groupTags.
  ///
  /// In en, this message translates to:
  /// **'Tags'**
  String get groupTags;

  /// No description provided for @groupTagsHint.
  ///
  /// In en, this message translates to:
  /// **'Separate with commas or spaces, up to 8'**
  String get groupTagsHint;

  /// No description provided for @groupJoinApproval.
  ///
  /// In en, this message translates to:
  /// **'Require join approval'**
  String get groupJoinApproval;

  /// No description provided for @groupJoinApprovalHint.
  ///
  /// In en, this message translates to:
  /// **'When enabled, admins approve new members before they join'**
  String get groupJoinApprovalHint;

  /// No description provided for @groupPostPermission.
  ///
  /// In en, this message translates to:
  /// **'Post permission'**
  String get groupPostPermission;

  /// No description provided for @groupPostPermissionAll.
  ///
  /// In en, this message translates to:
  /// **'All members'**
  String get groupPostPermissionAll;

  /// No description provided for @groupPostPermissionModeratorUp.
  ///
  /// In en, this message translates to:
  /// **'Admins and moderators'**
  String get groupPostPermissionModeratorUp;

  /// No description provided for @groupPostPermissionAdminOnly.
  ///
  /// In en, this message translates to:
  /// **'Admins only'**
  String get groupPostPermissionAdminOnly;

  /// No description provided for @groupInviteMaxUses.
  ///
  /// In en, this message translates to:
  /// **'Invite uses'**
  String get groupInviteMaxUses;

  /// No description provided for @groupInviteExpireHours.
  ///
  /// In en, this message translates to:
  /// **'Valid hours'**
  String get groupInviteExpireHours;

  /// No description provided for @groupDangerTitle.
  ///
  /// In en, this message translates to:
  /// **'Danger zone'**
  String get groupDangerTitle;

  /// No description provided for @groupDeleteConfirm.
  ///
  /// In en, this message translates to:
  /// **'Type group name to confirm deletion'**
  String get groupDeleteConfirm;

  /// No description provided for @groupDelete.
  ///
  /// In en, this message translates to:
  /// **'Delete group'**
  String get groupDelete;

  /// No description provided for @groupEmpty.
  ///
  /// In en, this message translates to:
  /// **'No groups'**
  String get groupEmpty;

  /// No description provided for @groupEmptyMy.
  ///
  /// In en, this message translates to:
  /// **'You haven\'t joined any groups yet'**
  String get groupEmptyMy;

  /// No description provided for @groupInvitesEmpty.
  ///
  /// In en, this message translates to:
  /// **'No invites'**
  String get groupInvitesEmpty;

  /// No description provided for @groupInvitesViewAll.
  ///
  /// In en, this message translates to:
  /// **'View all invitations'**
  String get groupInvitesViewAll;

  /// No description provided for @groupInvitesTargetUnavailable.
  ///
  /// In en, this message translates to:
  /// **'This invitation is no longer available.'**
  String get groupInvitesTargetUnavailable;

  /// No description provided for @groupInviteResponseAccept.
  ///
  /// In en, this message translates to:
  /// **'Accept invitation'**
  String get groupInviteResponseAccept;

  /// No description provided for @groupInviteResponseReject.
  ///
  /// In en, this message translates to:
  /// **'Decline invitation'**
  String get groupInviteResponseReject;

  /// No description provided for @groupInviteResponseAccepted.
  ///
  /// In en, this message translates to:
  /// **'Invitation accepted'**
  String get groupInviteResponseAccepted;

  /// No description provided for @groupInviteResponseRejected.
  ///
  /// In en, this message translates to:
  /// **'Invitation declined'**
  String get groupInviteResponseRejected;

  /// No description provided for @groupInviteResponseUnknown.
  ///
  /// In en, this message translates to:
  /// **'The response could not be confirmed. Reloading your invitations.'**
  String get groupInviteResponseUnknown;

  /// No description provided for @postCommentsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No comments yet'**
  String get postCommentsEmpty;

  /// No description provided for @postRepliesTitle.
  ///
  /// In en, this message translates to:
  /// **'Post replies'**
  String get postRepliesTitle;

  /// No description provided for @postRepliesEmpty.
  ///
  /// In en, this message translates to:
  /// **'No reply posts yet'**
  String get postRepliesEmpty;

  /// No description provided for @postRepliesWrite.
  ///
  /// In en, this message translates to:
  /// **'Write a reply post'**
  String get postRepliesWrite;

  /// No description provided for @postRepliesMore.
  ///
  /// In en, this message translates to:
  /// **'Load more replies'**
  String get postRepliesMore;

  /// No description provided for @postRepostsTitle.
  ///
  /// In en, this message translates to:
  /// **'Reposts'**
  String get postRepostsTitle;

  /// No description provided for @postRepostsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No reposts yet'**
  String get postRepostsEmpty;

  /// No description provided for @postRepostsMore.
  ///
  /// In en, this message translates to:
  /// **'Load more reposts'**
  String get postRepostsMore;

  /// No description provided for @postLikersTitle.
  ///
  /// In en, this message translates to:
  /// **'View likes'**
  String get postLikersTitle;

  /// No description provided for @postLikersEmpty.
  ///
  /// In en, this message translates to:
  /// **'No visible likes on this page'**
  String get postLikersEmpty;

  /// No description provided for @postLikersFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not load likes'**
  String get postLikersFailed;

  /// No description provided for @postLikersExpired.
  ///
  /// In en, this message translates to:
  /// **'Your session changed. Reopen the list from the post.'**
  String get postLikersExpired;

  /// No description provided for @postLikersRetry.
  ///
  /// In en, this message translates to:
  /// **'Retry'**
  String get postLikersRetry;

  /// No description provided for @postLikersPrevious.
  ///
  /// In en, this message translates to:
  /// **'Previous page'**
  String get postLikersPrevious;

  /// No description provided for @postLikersNext.
  ///
  /// In en, this message translates to:
  /// **'Next page'**
  String get postLikersNext;

  /// No description provided for @groupGroup.
  ///
  /// In en, this message translates to:
  /// **'Group'**
  String get groupGroup;

  /// No description provided for @groupInviteFrom.
  ///
  /// In en, this message translates to:
  /// **'From'**
  String get groupInviteFrom;

  /// No description provided for @groupMembers.
  ///
  /// In en, this message translates to:
  /// **'members'**
  String get groupMembers;

  /// No description provided for @groupJoin.
  ///
  /// In en, this message translates to:
  /// **'Join'**
  String get groupJoin;

  /// No description provided for @groupCancelRequest.
  ///
  /// In en, this message translates to:
  /// **'Cancel pending request'**
  String get groupCancelRequest;

  /// No description provided for @groupMembershipOwner.
  ///
  /// In en, this message translates to:
  /// **'You own this group'**
  String get groupMembershipOwner;

  /// No description provided for @groupMembershipUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Joining is unavailable'**
  String get groupMembershipUnavailable;

  /// No description provided for @groupMemberPostsOnly.
  ///
  /// In en, this message translates to:
  /// **'Only active members can view posts in this group'**
  String get groupMemberPostsOnly;

  /// No description provided for @groupLeave.
  ///
  /// In en, this message translates to:
  /// **'Leave'**
  String get groupLeave;

  /// No description provided for @moderationAdviceTitle.
  ///
  /// In en, this message translates to:
  /// **'AI review assistant'**
  String get moderationAdviceTitle;

  /// No description provided for @moderationAdviceDescription.
  ///
  /// In en, this message translates to:
  /// **'Uses the target’s public text and published rules. Review the recommendation before deciding what action to take.'**
  String get moderationAdviceDescription;

  /// No description provided for @moderationAdviceGenerate.
  ///
  /// In en, this message translates to:
  /// **'Generate advice'**
  String get moderationAdviceGenerate;

  /// No description provided for @moderationAdviceRefresh.
  ///
  /// In en, this message translates to:
  /// **'Refresh history'**
  String get moderationAdviceRefresh;

  /// No description provided for @moderationAdviceGenerating.
  ///
  /// In en, this message translates to:
  /// **'Generating advice…'**
  String get moderationAdviceGenerating;

  /// No description provided for @moderationAdviceStopGeneration.
  ///
  /// In en, this message translates to:
  /// **'Stop generating'**
  String get moderationAdviceStopGeneration;

  /// No description provided for @moderationAdviceGenerationSaved.
  ///
  /// In en, this message translates to:
  /// **'The advice was saved. Refresh history to view it.'**
  String get moderationAdviceGenerationSaved;

  /// No description provided for @moderationAdviceGenerationStopped.
  ///
  /// In en, this message translates to:
  /// **'Stopped waiting for advice. Refresh history to check whether it was saved.'**
  String get moderationAdviceGenerationStopped;

  /// No description provided for @moderationAdviceLoading.
  ///
  /// In en, this message translates to:
  /// **'Loading history…'**
  String get moderationAdviceLoading;

  /// No description provided for @moderationAdviceEmpty.
  ///
  /// In en, this message translates to:
  /// **'No saved advice for this target.'**
  String get moderationAdviceEmpty;

  /// No description provided for @moderationAdviceAnalysisTextOnly.
  ///
  /// In en, this message translates to:
  /// **'Text-only analysis'**
  String get moderationAdviceAnalysisTextOnly;

  /// No description provided for @moderationAdviceAnalysisTextAndImages.
  ///
  /// In en, this message translates to:
  /// **'Text and image analysis'**
  String get moderationAdviceAnalysisTextAndImages;

  /// No description provided for @moderationAdviceExpired.
  ///
  /// In en, this message translates to:
  /// **'This advice is no longer available because its evidence or rules changed.'**
  String get moderationAdviceExpired;

  /// No description provided for @moderationAdviceInsufficient.
  ///
  /// In en, this message translates to:
  /// **'There is not enough eligible public text to generate advice. Review the target manually.'**
  String get moderationAdviceInsufficient;

  /// No description provided for @moderationAdviceUnavailable.
  ///
  /// In en, this message translates to:
  /// **'The review assistant is temporarily unavailable.'**
  String get moderationAdviceUnavailable;

  /// No description provided for @moderationAdviceConflict.
  ///
  /// In en, this message translates to:
  /// **'The target, rules, or history changed. Refresh history before trying again.'**
  String get moderationAdviceConflict;

  /// No description provided for @moderationAdviceFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not load or generate advice. Refresh history before trying again.'**
  String get moderationAdviceFailed;

  /// No description provided for @moderationAdviceForbidden.
  ///
  /// In en, this message translates to:
  /// **'You don’t have access to this advice.'**
  String get moderationAdviceForbidden;

  /// No description provided for @moderationAdviceSessionChanged.
  ///
  /// In en, this message translates to:
  /// **'Your session changed. Reopen the review queue.'**
  String get moderationAdviceSessionChanged;

  /// No description provided for @moderationAdviceRule.
  ///
  /// In en, this message translates to:
  /// **'Rule #{id} · version {version}'**
  String moderationAdviceRule({required String id, required String version});

  /// No description provided for @moderationAdviceOpenSource.
  ///
  /// In en, this message translates to:
  /// **'Open reviewed content'**
  String get moderationAdviceOpenSource;

  /// No description provided for @moderationAdviceFeedbackLabel.
  ///
  /// In en, this message translates to:
  /// **'Rate this review advice'**
  String get moderationAdviceFeedbackLabel;

  /// No description provided for @moderationAdviceFeedbackSaving.
  ///
  /// In en, this message translates to:
  /// **'Saving rating…'**
  String get moderationAdviceFeedbackSaving;

  /// No description provided for @moderationAdviceDeleteConversation.
  ///
  /// In en, this message translates to:
  /// **'Delete current AI conversation'**
  String get moderationAdviceDeleteConversation;

  /// No description provided for @moderationAdviceDeleteHistoricalConversation.
  ///
  /// In en, this message translates to:
  /// **'Delete this advice’s conversation'**
  String get moderationAdviceDeleteHistoricalConversation;

  /// No description provided for @moderationAdviceDeleteHistoricalPrompt.
  ///
  /// In en, this message translates to:
  /// **'Delete all advice and ratings in the selected conversation?'**
  String get moderationAdviceDeleteHistoricalPrompt;

  /// No description provided for @moderationAdviceDeletePrompt.
  ///
  /// In en, this message translates to:
  /// **'Delete the advice and ratings in this AI conversation? Other conversations and the moderation case will be kept.'**
  String get moderationAdviceDeletePrompt;

  /// No description provided for @moderationAdviceConfirmDelete.
  ///
  /// In en, this message translates to:
  /// **'Confirm conversation deletion'**
  String get moderationAdviceConfirmDelete;

  /// No description provided for @moderationAdviceDeleting.
  ///
  /// In en, this message translates to:
  /// **'Deleting AI conversation…'**
  String get moderationAdviceDeleting;

  /// No description provided for @moderationAdviceDeleted.
  ///
  /// In en, this message translates to:
  /// **'AI conversation deleted.'**
  String get moderationAdviceDeleted;

  /// No description provided for @moderationAdviceDeleteUnknown.
  ///
  /// In en, this message translates to:
  /// **'Could not confirm deletion. Refresh history to check.'**
  String get moderationAdviceDeleteUnknown;

  /// No description provided for @moderationAdviceFeedbackSaved.
  ///
  /// In en, this message translates to:
  /// **'Rating saved.'**
  String get moderationAdviceFeedbackSaved;

  /// No description provided for @moderationAdviceFeedbackUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Ratings are temporarily unavailable. Refresh history to view the advice.'**
  String get moderationAdviceFeedbackUnavailable;

  /// No description provided for @moderationAdviceFeedbackFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not confirm the rating. Refresh history before trying again.'**
  String get moderationAdviceFeedbackFailed;

  /// No description provided for @moderationAdviceFeedbackHelpful.
  ///
  /// In en, this message translates to:
  /// **'Helpful'**
  String get moderationAdviceFeedbackHelpful;

  /// No description provided for @moderationAdviceFeedbackIncorrect.
  ///
  /// In en, this message translates to:
  /// **'Incorrect'**
  String get moderationAdviceFeedbackIncorrect;

  /// No description provided for @moderationAdviceFeedbackInsufficient.
  ///
  /// In en, this message translates to:
  /// **'Insufficient evidence'**
  String get moderationAdviceFeedbackInsufficient;

  /// No description provided for @moderationAdviceLoadingRule.
  ///
  /// In en, this message translates to:
  /// **'Loading rule…'**
  String get moderationAdviceLoadingRule;

  /// No description provided for @moderationAdviceRuleUnavailable.
  ///
  /// In en, this message translates to:
  /// **'This rule version is unavailable in this app build.'**
  String get moderationAdviceRuleUnavailable;

  /// No description provided for @moderationAdviceRiskNone.
  ///
  /// In en, this message translates to:
  /// **'No risk identified'**
  String get moderationAdviceRiskNone;

  /// No description provided for @moderationAdviceRiskSpam.
  ///
  /// In en, this message translates to:
  /// **'Spam'**
  String get moderationAdviceRiskSpam;

  /// No description provided for @moderationAdviceRiskHarassment.
  ///
  /// In en, this message translates to:
  /// **'Harassment'**
  String get moderationAdviceRiskHarassment;

  /// No description provided for @moderationAdviceRiskHate.
  ///
  /// In en, this message translates to:
  /// **'Hate'**
  String get moderationAdviceRiskHate;

  /// No description provided for @moderationAdviceRiskViolence.
  ///
  /// In en, this message translates to:
  /// **'Violence'**
  String get moderationAdviceRiskViolence;

  /// No description provided for @moderationAdviceRiskAdult.
  ///
  /// In en, this message translates to:
  /// **'Adult content'**
  String get moderationAdviceRiskAdult;

  /// No description provided for @moderationAdviceRiskMisinformation.
  ///
  /// In en, this message translates to:
  /// **'Misinformation'**
  String get moderationAdviceRiskMisinformation;

  /// No description provided for @moderationAdviceRiskCopyright.
  ///
  /// In en, this message translates to:
  /// **'Copyright'**
  String get moderationAdviceRiskCopyright;

  /// No description provided for @moderationAdviceRiskOther.
  ///
  /// In en, this message translates to:
  /// **'Other risk'**
  String get moderationAdviceRiskOther;

  /// No description provided for @moderationAdviceRecommendationNoAction.
  ///
  /// In en, this message translates to:
  /// **'No action suggested'**
  String get moderationAdviceRecommendationNoAction;

  /// No description provided for @moderationAdviceRecommendationHumanReview.
  ///
  /// In en, this message translates to:
  /// **'Manual review suggested'**
  String get moderationAdviceRecommendationHumanReview;

  /// No description provided for @moderationAdviceRecommendationConsiderRemoval.
  ///
  /// In en, this message translates to:
  /// **'Consider removal'**
  String get moderationAdviceRecommendationConsiderRemoval;

  /// No description provided for @aiGroupDraftTitle.
  ///
  /// In en, this message translates to:
  /// **'Group drafts'**
  String get aiGroupDraftTitle;

  /// No description provided for @aiGroupDraftHistory.
  ///
  /// In en, this message translates to:
  /// **'Conversation history'**
  String get aiGroupDraftHistory;

  /// No description provided for @aiGroupDraftNew.
  ///
  /// In en, this message translates to:
  /// **'New conversation'**
  String get aiGroupDraftNew;

  /// No description provided for @aiGroupDraftDelete.
  ///
  /// In en, this message translates to:
  /// **'Delete conversation'**
  String get aiGroupDraftDelete;

  /// No description provided for @aiGroupDraftDeleteQuestion.
  ///
  /// In en, this message translates to:
  /// **'Delete this conversation and its drafts?'**
  String get aiGroupDraftDeleteQuestion;

  /// No description provided for @aiGroupDraftConfirmDelete.
  ///
  /// In en, this message translates to:
  /// **'Confirm delete'**
  String get aiGroupDraftConfirmDelete;

  /// No description provided for @aiGroupDraftDeleted.
  ///
  /// In en, this message translates to:
  /// **'Conversation deleted.'**
  String get aiGroupDraftDeleted;

  /// No description provided for @aiGroupDraftDeleteFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not confirm deletion. Refresh history.'**
  String get aiGroupDraftDeleteFailed;

  /// No description provided for @aiGroupDraftUntitled.
  ///
  /// In en, this message translates to:
  /// **'Group conversation'**
  String get aiGroupDraftUntitled;

  /// No description provided for @aiGroupDraftNoHistory.
  ///
  /// In en, this message translates to:
  /// **'No draft conversations for this group yet.'**
  String get aiGroupDraftNoHistory;

  /// No description provided for @aiGroupDraftMore.
  ///
  /// In en, this message translates to:
  /// **'Load more'**
  String get aiGroupDraftMore;

  /// No description provided for @aiGroupDraftKind.
  ///
  /// In en, this message translates to:
  /// **'Draft type'**
  String get aiGroupDraftKind;

  /// No description provided for @aiGroupDraftSearchTerm.
  ///
  /// In en, this message translates to:
  /// **'Search phrase (optional)'**
  String get aiGroupDraftSearchTerm;

  /// No description provided for @aiGroupDraftSearchInvalid.
  ///
  /// In en, this message translates to:
  /// **'Use at most 256 UTF-8 bytes and omit control characters.'**
  String get aiGroupDraftSearchInvalid;

  /// No description provided for @aiGroupDraftWeeklyReport.
  ///
  /// In en, this message translates to:
  /// **'Weekly report'**
  String get aiGroupDraftWeeklyReport;

  /// No description provided for @aiGroupDraftSkill.
  ///
  /// In en, this message translates to:
  /// **'Skill'**
  String get aiGroupDraftSkill;

  /// No description provided for @aiGroupDraftAutomaticSkill.
  ///
  /// In en, this message translates to:
  /// **'Automatic skill'**
  String get aiGroupDraftAutomaticSkill;

  /// No description provided for @aiGroupDraftGroupBriefSkill.
  ///
  /// In en, this message translates to:
  /// **'Group operations'**
  String get aiGroupDraftGroupBriefSkill;

  /// No description provided for @aiGroupDraftFaq.
  ///
  /// In en, this message translates to:
  /// **'FAQ'**
  String get aiGroupDraftFaq;

  /// No description provided for @aiGroupDraftAnnouncement.
  ///
  /// In en, this message translates to:
  /// **'Announcement'**
  String get aiGroupDraftAnnouncement;

  /// No description provided for @aiGroupDraftActivityPlan.
  ///
  /// In en, this message translates to:
  /// **'Activity plan'**
  String get aiGroupDraftActivityPlan;

  /// No description provided for @aiGroupDraftGenerate.
  ///
  /// In en, this message translates to:
  /// **'Generate draft'**
  String get aiGroupDraftGenerate;

  /// No description provided for @aiGroupDraftGenerating.
  ///
  /// In en, this message translates to:
  /// **'Generating draft…'**
  String get aiGroupDraftGenerating;

  /// No description provided for @aiGroupDraftWorking.
  ///
  /// In en, this message translates to:
  /// **'Working…'**
  String get aiGroupDraftWorking;

  /// No description provided for @aiGroupDraftSessionChanged.
  ///
  /// In en, this message translates to:
  /// **'Your session changed. Reopen group management.'**
  String get aiGroupDraftSessionChanged;

  /// No description provided for @aiGroupDraftForbidden.
  ///
  /// In en, this message translates to:
  /// **'This feature is available to active owners and admins of public groups.'**
  String get aiGroupDraftForbidden;

  /// No description provided for @aiGroupDraftConflict.
  ///
  /// In en, this message translates to:
  /// **'The conversation or its sources changed. Refresh to continue.'**
  String get aiGroupDraftConflict;

  /// No description provided for @aiGroupDraftUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Group drafts are temporarily unavailable. Refresh to try again.'**
  String get aiGroupDraftUnavailable;

  /// No description provided for @aiGroupDraftQuota.
  ///
  /// In en, this message translates to:
  /// **'AI request quota reached. Try again later.'**
  String get aiGroupDraftQuota;

  /// No description provided for @aiGroupDraftQuotaRetry.
  ///
  /// In en, this message translates to:
  /// **'AI request quota reached. Try again in {seconds} seconds.'**
  String aiGroupDraftQuotaRetry({required String seconds});

  /// No description provided for @aiGroupDraftGenerationSaved.
  ///
  /// In en, this message translates to:
  /// **'The draft was saved. Refresh history to view it.'**
  String get aiGroupDraftGenerationSaved;

  /// No description provided for @aiGroupDraftRequestFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not complete the request. Refresh history before retrying.'**
  String get aiGroupDraftRequestFailed;

  /// No description provided for @aiGroupDraftConversationMissing.
  ///
  /// In en, this message translates to:
  /// **'This conversation is no longer available.'**
  String get aiGroupDraftConversationMissing;

  /// No description provided for @aiGroupDraftInsufficient.
  ///
  /// In en, this message translates to:
  /// **'No public sources are available for this time window.'**
  String get aiGroupDraftInsufficient;

  /// No description provided for @aiGroupDraftCancelled.
  ///
  /// In en, this message translates to:
  /// **'Stopped waiting. Refresh history to see whether a draft was saved.'**
  String get aiGroupDraftCancelled;

  /// No description provided for @aiGroupDraftReview.
  ///
  /// In en, this message translates to:
  /// **'Review and edit'**
  String get aiGroupDraftReview;

  /// No description provided for @aiGroupDraftReviewTitle.
  ///
  /// In en, this message translates to:
  /// **'Review before posting to this group'**
  String get aiGroupDraftReviewTitle;

  /// No description provided for @aiGroupDraftDraftText.
  ///
  /// In en, this message translates to:
  /// **'Post text'**
  String get aiGroupDraftDraftText;

  /// No description provided for @aiGroupDraftPublishAsAnnouncement.
  ///
  /// In en, this message translates to:
  /// **'Post as a group announcement'**
  String get aiGroupDraftPublishAsAnnouncement;

  /// No description provided for @aiGroupDraftConfirmPublish.
  ///
  /// In en, this message translates to:
  /// **'Confirm post'**
  String get aiGroupDraftConfirmPublish;

  /// No description provided for @aiGroupDraftPublished.
  ///
  /// In en, this message translates to:
  /// **'Posted to this group.'**
  String get aiGroupDraftPublished;

  /// No description provided for @aiGroupDraftSavedToCloud.
  ///
  /// In en, this message translates to:
  /// **'Saved to this group’s cloud drafts.'**
  String get aiGroupDraftSavedToCloud;

  /// No description provided for @aiGroupDraftSaveCloudFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not save the cloud draft. Try again.'**
  String get aiGroupDraftSaveCloudFailed;

  /// No description provided for @aiGroupDraftPublishFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not confirm publication. Check group posts before retrying.'**
  String get aiGroupDraftPublishFailed;

  /// No description provided for @aiGroupDraftCheckGroupPosts.
  ///
  /// In en, this message translates to:
  /// **'Open group posts'**
  String get aiGroupDraftCheckGroupPosts;

  /// No description provided for @aiGroupDraftConfirmPublicationRetry.
  ///
  /// In en, this message translates to:
  /// **'I checked the group feed and want to post again'**
  String get aiGroupDraftConfirmPublicationRetry;

  /// No description provided for @aiGroupDraftReviewRestored.
  ///
  /// In en, this message translates to:
  /// **'Your edits were kept. If the last result was uncertain, check group posts before posting again.'**
  String get aiGroupDraftReviewRestored;

  /// No description provided for @aiGroupDraftTooLong.
  ///
  /// In en, this message translates to:
  /// **'Shorten the post to 4,000 bytes or less.'**
  String get aiGroupDraftTooLong;

  /// No description provided for @aiGroupDraftDraftBytes.
  ///
  /// In en, this message translates to:
  /// **'{bytes} / 4,000 bytes'**
  String aiGroupDraftDraftBytes({required String bytes});

  /// No description provided for @aiGroupDraftOpenPost.
  ///
  /// In en, this message translates to:
  /// **'View published post'**
  String get aiGroupDraftOpenPost;

  /// No description provided for @aiGroupDraftPost.
  ///
  /// In en, this message translates to:
  /// **'Post'**
  String get aiGroupDraftPost;

  /// No description provided for @aiGroupDraftComment.
  ///
  /// In en, this message translates to:
  /// **'Comment'**
  String get aiGroupDraftComment;

  /// No description provided for @aiGroupDraftSources.
  ///
  /// In en, this message translates to:
  /// **'Sources'**
  String get aiGroupDraftSources;

  /// No description provided for @aiGroupDraftUsedTools.
  ///
  /// In en, this message translates to:
  /// **'Tools used: {tools}'**
  String aiGroupDraftUsedTools({required String tools});

  /// No description provided for @aiGroupDraftPublicSearch.
  ///
  /// In en, this message translates to:
  /// **'Search public content'**
  String get aiGroupDraftPublicSearch;

  /// No description provided for @aiGroupDraftPublicStatistics.
  ///
  /// In en, this message translates to:
  /// **'Count public activity'**
  String get aiGroupDraftPublicStatistics;

  /// No description provided for @aiGroupDraftCommunitySentimentSummary.
  ///
  /// In en, this message translates to:
  /// **'Summarize community sentiment'**
  String get aiGroupDraftCommunitySentimentSummary;

  /// No description provided for @aiGroupDraftSourceUnavailable.
  ///
  /// In en, this message translates to:
  /// **'This source is no longer available.'**
  String get aiGroupDraftSourceUnavailable;

  /// No description provided for @aiGroupDraftStaleDraft.
  ///
  /// In en, this message translates to:
  /// **'The sources changed. This draft is unavailable.'**
  String get aiGroupDraftStaleDraft;

  /// No description provided for @groupNewPost.
  ///
  /// In en, this message translates to:
  /// **'New post'**
  String get groupNewPost;

  /// No description provided for @groupPostsTitle.
  ///
  /// In en, this message translates to:
  /// **'Group posts'**
  String get groupPostsTitle;

  /// No description provided for @groupFilterAllGroups.
  ///
  /// In en, this message translates to:
  /// **'All groups'**
  String get groupFilterAllGroups;

  /// No description provided for @groupPostsLoadMore.
  ///
  /// In en, this message translates to:
  /// **'Load more group posts'**
  String get groupPostsLoadMore;

  /// No description provided for @groupTypeAll.
  ///
  /// In en, this message translates to:
  /// **'All'**
  String get groupTypeAll;

  /// No description provided for @groupTypePinned.
  ///
  /// In en, this message translates to:
  /// **'Pinned'**
  String get groupTypePinned;

  /// No description provided for @groupTypeAnnouncement.
  ///
  /// In en, this message translates to:
  /// **'Announcements'**
  String get groupTypeAnnouncement;

  /// No description provided for @groupPin.
  ///
  /// In en, this message translates to:
  /// **'Pin'**
  String get groupPin;

  /// No description provided for @groupUnpin.
  ///
  /// In en, this message translates to:
  /// **'Unpin'**
  String get groupUnpin;

  /// No description provided for @groupNotifications.
  ///
  /// In en, this message translates to:
  /// **'Group notifications'**
  String get groupNotifications;

  /// No description provided for @groupNotificationsHint.
  ///
  /// In en, this message translates to:
  /// **'Receive post and comment notifications from this group'**
  String get groupNotificationsHint;

  /// No description provided for @groupMemberUpdated.
  ///
  /// In en, this message translates to:
  /// **'Member updated'**
  String get groupMemberUpdated;

  /// No description provided for @groupMemberRemoved.
  ///
  /// In en, this message translates to:
  /// **'Member removed'**
  String get groupMemberRemoved;

  /// No description provided for @groupMemberApproved.
  ///
  /// In en, this message translates to:
  /// **'Member approved'**
  String get groupMemberApproved;

  /// No description provided for @groupMemberRejected.
  ///
  /// In en, this message translates to:
  /// **'Member rejected'**
  String get groupMemberRejected;

  /// No description provided for @groupChangeRole.
  ///
  /// In en, this message translates to:
  /// **'Change role'**
  String get groupChangeRole;

  /// No description provided for @groupMute.
  ///
  /// In en, this message translates to:
  /// **'Mute'**
  String get groupMute;

  /// No description provided for @groupUnmute.
  ///
  /// In en, this message translates to:
  /// **'Unmute'**
  String get groupUnmute;

  /// No description provided for @groupRemoveMember.
  ///
  /// In en, this message translates to:
  /// **'Remove member'**
  String get groupRemoveMember;

  /// No description provided for @groupPendingMembers.
  ///
  /// In en, this message translates to:
  /// **'Pending members'**
  String get groupPendingMembers;

  /// No description provided for @groupApproveMember.
  ///
  /// In en, this message translates to:
  /// **'Approve member'**
  String get groupApproveMember;

  /// No description provided for @groupRejectMember.
  ///
  /// In en, this message translates to:
  /// **'Reject member'**
  String get groupRejectMember;

  /// No description provided for @groupMemberSearch.
  ///
  /// In en, this message translates to:
  /// **'Search loaded members'**
  String get groupMemberSearch;

  /// No description provided for @groupEmptyMembers.
  ///
  /// In en, this message translates to:
  /// **'No members'**
  String get groupEmptyMembers;

  /// No description provided for @groupTransferOwnership.
  ///
  /// In en, this message translates to:
  /// **'Transfer ownership'**
  String get groupTransferOwnership;

  /// No description provided for @groupOwnershipTransferred.
  ///
  /// In en, this message translates to:
  /// **'Group ownership transferred'**
  String get groupOwnershipTransferred;

  /// No description provided for @groupComposeHint.
  ///
  /// In en, this message translates to:
  /// **'Share something with the group...'**
  String get groupComposeHint;

  /// No description provided for @groupComposeAnnouncement.
  ///
  /// In en, this message translates to:
  /// **'Publish as an announcement'**
  String get groupComposeAnnouncement;

  /// No description provided for @groupComposeAddImage.
  ///
  /// In en, this message translates to:
  /// **'Add image'**
  String get groupComposeAddImage;

  /// No description provided for @groupComposeUploading.
  ///
  /// In en, this message translates to:
  /// **'Uploading image'**
  String get groupComposeUploading;

  /// No description provided for @groupComposeRemoveImage.
  ///
  /// In en, this message translates to:
  /// **'Remove image'**
  String get groupComposeRemoveImage;

  /// No description provided for @groupComposeImageNumber.
  ///
  /// In en, this message translates to:
  /// **'Image {number}'**
  String groupComposeImageNumber({required String number});

  /// No description provided for @groupComposeAttachmentLimit.
  ///
  /// In en, this message translates to:
  /// **'The combined image URLs are too long.'**
  String get groupComposeAttachmentLimit;

  /// No description provided for @groupComposeAttachmentFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not upload the image. Try again.'**
  String get groupComposeAttachmentFailed;

  /// No description provided for @groupComposeTooLong.
  ///
  /// In en, this message translates to:
  /// **'Shorten the content to at most 4,000 bytes.'**
  String get groupComposeTooLong;

  /// No description provided for @groupComposeSuccess.
  ///
  /// In en, this message translates to:
  /// **'Published to the group.'**
  String get groupComposeSuccess;

  /// No description provided for @groupComposeUnconfirmed.
  ///
  /// In en, this message translates to:
  /// **'Could not confirm publication. Refresh the group feed before retrying.'**
  String get groupComposeUnconfirmed;

  /// No description provided for @groupNoPosts.
  ///
  /// In en, this message translates to:
  /// **'No posts in this group'**
  String get groupNoPosts;

  /// No description provided for @groupManage.
  ///
  /// In en, this message translates to:
  /// **'Manage group'**
  String get groupManage;

  /// No description provided for @groupAuditTitle.
  ///
  /// In en, this message translates to:
  /// **'Audit log'**
  String get groupAuditTitle;

  /// No description provided for @groupAuditEmpty.
  ///
  /// In en, this message translates to:
  /// **'No audit entries on this page'**
  String get groupAuditEmpty;

  /// No description provided for @groupAuditFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not load the audit log'**
  String get groupAuditFailed;

  /// No description provided for @groupAuditExpired.
  ///
  /// In en, this message translates to:
  /// **'Your session changed. Reopen group management.'**
  String get groupAuditExpired;

  /// No description provided for @groupAuditActor.
  ///
  /// In en, this message translates to:
  /// **'Actor #{id}'**
  String groupAuditActor({required String id});

  /// No description provided for @groupAuditUser.
  ///
  /// In en, this message translates to:
  /// **'Target user #{id}'**
  String groupAuditUser({required String id});

  /// No description provided for @groupAuditPost.
  ///
  /// In en, this message translates to:
  /// **'Target post #{id}'**
  String groupAuditPost({required String id});

  /// No description provided for @groupAuditComment.
  ///
  /// In en, this message translates to:
  /// **'Target comment #{id}'**
  String groupAuditComment({required String id});

  /// No description provided for @groupAuditRetry.
  ///
  /// In en, this message translates to:
  /// **'Retry'**
  String get groupAuditRetry;

  /// No description provided for @groupAuditPrevious.
  ///
  /// In en, this message translates to:
  /// **'Previous page'**
  String get groupAuditPrevious;

  /// No description provided for @groupAuditNext.
  ///
  /// In en, this message translates to:
  /// **'Next page'**
  String get groupAuditNext;

  /// No description provided for @groupUpdated.
  ///
  /// In en, this message translates to:
  /// **'Group updated'**
  String get groupUpdated;

  /// No description provided for @groupInviteCreated.
  ///
  /// In en, this message translates to:
  /// **'Invite created'**
  String get groupInviteCreated;

  /// No description provided for @groupInviteCodeHint.
  ///
  /// In en, this message translates to:
  /// **'Share this invite code so others can join.'**
  String get groupInviteCodeHint;

  /// No description provided for @groupInviteCopied.
  ///
  /// In en, this message translates to:
  /// **'Invite code copied'**
  String get groupInviteCopied;

  /// No description provided for @groupInviteHistoryTitle.
  ///
  /// In en, this message translates to:
  /// **'Invite history'**
  String get groupInviteHistoryTitle;

  /// No description provided for @groupInviteHistoryFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not load invite history'**
  String get groupInviteHistoryFailed;

  /// No description provided for @groupInviteHistoryEmpty.
  ///
  /// In en, this message translates to:
  /// **'No invites on this page'**
  String get groupInviteHistoryEmpty;

  /// No description provided for @groupInviteHistoryExpires.
  ///
  /// In en, this message translates to:
  /// **'Expires'**
  String get groupInviteHistoryExpires;

  /// No description provided for @groupInviteHistoryCopy.
  ///
  /// In en, this message translates to:
  /// **'Copy invite code'**
  String get groupInviteHistoryCopy;

  /// No description provided for @groupInviteRecipientTitle.
  ///
  /// In en, this message translates to:
  /// **'Invite a specific user'**
  String get groupInviteRecipientTitle;

  /// No description provided for @groupInviteRecipientQuery.
  ///
  /// In en, this message translates to:
  /// **'Username or display name'**
  String get groupInviteRecipientQuery;

  /// No description provided for @groupInviteRecipientSearch.
  ///
  /// In en, this message translates to:
  /// **'Search users'**
  String get groupInviteRecipientSearch;

  /// No description provided for @groupInviteRecipientMessage.
  ///
  /// In en, this message translates to:
  /// **'Optional invitation message'**
  String get groupInviteRecipientMessage;

  /// No description provided for @groupInviteRecipientSend.
  ///
  /// In en, this message translates to:
  /// **'Send invitation'**
  String get groupInviteRecipientSend;

  /// No description provided for @groupInviteRecipientSent.
  ///
  /// In en, this message translates to:
  /// **'Invitation sent'**
  String get groupInviteRecipientSent;

  /// No description provided for @groupInviteRecipientEmpty.
  ///
  /// In en, this message translates to:
  /// **'No matching users'**
  String get groupInviteRecipientEmpty;

  /// No description provided for @groupInviteRecipientSearchFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not search users. Try again.'**
  String get groupInviteRecipientSearchFailed;

  /// No description provided for @groupInviteRecipientRejected.
  ///
  /// In en, this message translates to:
  /// **'Invitation rejected. Check the recipient and your group permissions.'**
  String get groupInviteRecipientRejected;

  /// No description provided for @groupInviteRecipientUnknown.
  ///
  /// In en, this message translates to:
  /// **'Sending could not be confirmed. Check invite history before trying again.'**
  String get groupInviteRecipientUnknown;

  /// No description provided for @groupInviteRecipientInvalidHours.
  ///
  /// In en, this message translates to:
  /// **'The invitation must be valid for 1 to 8760 hours.'**
  String get groupInviteRecipientInvalidHours;

  /// No description provided for @groupInviteRecipientMessageTooLong.
  ///
  /// In en, this message translates to:
  /// **'The invitation message must fit within 200 UTF-8 bytes.'**
  String get groupInviteRecipientMessageTooLong;

  /// No description provided for @groupCreateInvite.
  ///
  /// In en, this message translates to:
  /// **'Create invite'**
  String get groupCreateInvite;

  /// No description provided for @groupMembersTitle.
  ///
  /// In en, this message translates to:
  /// **'Members'**
  String get groupMembersTitle;

  /// No description provided for @discoverTrendingTags.
  ///
  /// In en, this message translates to:
  /// **'Trending tags'**
  String get discoverTrendingTags;

  /// No description provided for @searchEmpty.
  ///
  /// In en, this message translates to:
  /// **'No results found'**
  String get searchEmpty;

  /// No description provided for @accountAnalyticsTitle.
  ///
  /// In en, this message translates to:
  /// **'Personal analysis'**
  String get accountAnalyticsTitle;

  /// No description provided for @accountAnalyticsDescription.
  ///
  /// In en, this message translates to:
  /// **'Review 14-day content performance and engagement for:'**
  String get accountAnalyticsDescription;

  /// No description provided for @accountAnalyticsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No personal analytics yet'**
  String get accountAnalyticsEmpty;

  /// No description provided for @accountAnalyticsTotalPosts.
  ///
  /// In en, this message translates to:
  /// **'Total posts'**
  String get accountAnalyticsTotalPosts;

  /// No description provided for @accountAnalyticsPostsThisWeek.
  ///
  /// In en, this message translates to:
  /// **'Posts this week'**
  String get accountAnalyticsPostsThisWeek;

  /// No description provided for @accountAnalyticsLikesReceived.
  ///
  /// In en, this message translates to:
  /// **'Likes received'**
  String get accountAnalyticsLikesReceived;

  /// No description provided for @accountAnalyticsLikesGiven.
  ///
  /// In en, this message translates to:
  /// **'Likes given'**
  String get accountAnalyticsLikesGiven;

  /// No description provided for @accountAnalyticsCommentsMade.
  ///
  /// In en, this message translates to:
  /// **'Comments made'**
  String get accountAnalyticsCommentsMade;

  /// No description provided for @accountAnalyticsEngagementScore.
  ///
  /// In en, this message translates to:
  /// **'Engagement score'**
  String get accountAnalyticsEngagementScore;

  /// No description provided for @accountAnalyticsDailyTitle.
  ///
  /// In en, this message translates to:
  /// **'Daily trend'**
  String get accountAnalyticsDailyTitle;

  /// No description provided for @accountAnalyticsDailyRange.
  ///
  /// In en, this message translates to:
  /// **'Date range'**
  String get accountAnalyticsDailyRange;

  /// No description provided for @accountAnalyticsRangeDays.
  ///
  /// In en, this message translates to:
  /// **'Last {days} days'**
  String accountAnalyticsRangeDays({required String days});

  /// No description provided for @accountAnalyticsDailyFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not load daily analytics.'**
  String get accountAnalyticsDailyFailed;

  /// No description provided for @accountAnalyticsDailyDescription.
  ///
  /// In en, this message translates to:
  /// **'Daily publishing, received engagement, and outgoing engagement.'**
  String get accountAnalyticsDailyDescription;

  /// No description provided for @accountAnalyticsDailyEmpty.
  ///
  /// In en, this message translates to:
  /// **'No trend data yet'**
  String get accountAnalyticsDailyEmpty;

  /// No description provided for @accountAnalyticsDailyPosts.
  ///
  /// In en, this message translates to:
  /// **'Posts'**
  String get accountAnalyticsDailyPosts;

  /// No description provided for @accountAnalyticsDailyReceived.
  ///
  /// In en, this message translates to:
  /// **'Received'**
  String get accountAnalyticsDailyReceived;

  /// No description provided for @accountAnalyticsDailyOutgoing.
  ///
  /// In en, this message translates to:
  /// **'Outgoing'**
  String get accountAnalyticsDailyOutgoing;

  /// No description provided for @accountDataTitle.
  ///
  /// In en, this message translates to:
  /// **'Data analysis'**
  String get accountDataTitle;

  /// No description provided for @accountDataDescription.
  ///
  /// In en, this message translates to:
  /// **'Review views, interactions, and like rate for your posts.'**
  String get accountDataDescription;

  /// No description provided for @accountDataEmpty.
  ///
  /// In en, this message translates to:
  /// **'No data analysis yet'**
  String get accountDataEmpty;

  /// No description provided for @accountDataEmptyContent.
  ///
  /// In en, this message translates to:
  /// **'No text content'**
  String get accountDataEmptyContent;

  /// No description provided for @accountDataTotalPosts.
  ///
  /// In en, this message translates to:
  /// **'Posts'**
  String get accountDataTotalPosts;

  /// No description provided for @accountDataCoverage.
  ///
  /// In en, this message translates to:
  /// **'Statistics available for {confirmed} of {loaded} loaded posts'**
  String accountDataCoverage({
    required String confirmed,
    required String loaded,
  });

  /// No description provided for @accountDataAnalyticsUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Statistics unavailable for this post'**
  String get accountDataAnalyticsUnavailable;

  /// No description provided for @accountDataTotalViews.
  ///
  /// In en, this message translates to:
  /// **'Total views'**
  String get accountDataTotalViews;

  /// No description provided for @accountDataTotalInteractions.
  ///
  /// In en, this message translates to:
  /// **'Interactions'**
  String get accountDataTotalInteractions;

  /// No description provided for @accountDataAvgLikeRate.
  ///
  /// In en, this message translates to:
  /// **'Avg like rate'**
  String get accountDataAvgLikeRate;

  /// No description provided for @accountDataViews.
  ///
  /// In en, this message translates to:
  /// **'Views'**
  String get accountDataViews;

  /// No description provided for @accountDataLikes.
  ///
  /// In en, this message translates to:
  /// **'Likes'**
  String get accountDataLikes;

  /// No description provided for @accountDataComments.
  ///
  /// In en, this message translates to:
  /// **'Comments'**
  String get accountDataComments;

  /// No description provided for @accountDataReplies.
  ///
  /// In en, this message translates to:
  /// **'Replies'**
  String get accountDataReplies;

  /// No description provided for @accountDataRetweets.
  ///
  /// In en, this message translates to:
  /// **'Reposts'**
  String get accountDataRetweets;

  /// No description provided for @accountDataEngagement.
  ///
  /// In en, this message translates to:
  /// **'Engagement'**
  String get accountDataEngagement;

  /// No description provided for @accountDataLikeRate.
  ///
  /// In en, this message translates to:
  /// **'Like rate'**
  String get accountDataLikeRate;

  /// No description provided for @accountSessionsTitle.
  ///
  /// In en, this message translates to:
  /// **'Sessions'**
  String get accountSessionsTitle;

  /// No description provided for @accountSessionsRevoke.
  ///
  /// In en, this message translates to:
  /// **'Sign out this device'**
  String get accountSessionsRevoke;

  /// No description provided for @accountSessionsRevokeOthers.
  ///
  /// In en, this message translates to:
  /// **'Revoke others'**
  String get accountSessionsRevokeOthers;

  /// No description provided for @accountSessionsRevokeOthersBody.
  ///
  /// In en, this message translates to:
  /// **'Sign out from all other devices?'**
  String get accountSessionsRevokeOthersBody;

  /// No description provided for @accountSessionsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No active sessions'**
  String get accountSessionsEmpty;

  /// No description provided for @accountSessionsRefresh.
  ///
  /// In en, this message translates to:
  /// **'Refresh devices'**
  String get accountSessionsRefresh;

  /// No description provided for @accountSessionsPreviousPage.
  ///
  /// In en, this message translates to:
  /// **'Previous page'**
  String get accountSessionsPreviousPage;

  /// No description provided for @accountSessionsNextPage.
  ///
  /// In en, this message translates to:
  /// **'Next page'**
  String get accountSessionsNextPage;

  /// No description provided for @accountSessionsUnknownDevice.
  ///
  /// In en, this message translates to:
  /// **'Unknown device'**
  String get accountSessionsUnknownDevice;

  /// No description provided for @accountSessionsIp.
  ///
  /// In en, this message translates to:
  /// **'IP'**
  String get accountSessionsIp;

  /// No description provided for @accountSessionsLast.
  ///
  /// In en, this message translates to:
  /// **'Last'**
  String get accountSessionsLast;

  /// No description provided for @accountSecurityTitle.
  ///
  /// In en, this message translates to:
  /// **'Security'**
  String get accountSecurityTitle;

  /// No description provided for @accountSecuritySessionChanged.
  ///
  /// In en, this message translates to:
  /// **'Your session changed. Reopen security settings to continue.'**
  String get accountSecuritySessionChanged;

  /// No description provided for @accountSecurityReopen.
  ///
  /// In en, this message translates to:
  /// **'Reopen security settings'**
  String get accountSecurityReopen;

  /// No description provided for @settingsReopen.
  ///
  /// In en, this message translates to:
  /// **'Reopen settings'**
  String get settingsReopen;

  /// No description provided for @settingsSessionChanged.
  ///
  /// In en, this message translates to:
  /// **'Your session changed. Reopen settings to continue.'**
  String get settingsSessionChanged;

  /// No description provided for @settingsSaveUncertain.
  ///
  /// In en, this message translates to:
  /// **'The save result could not be confirmed. Reload settings before making another change.'**
  String get settingsSaveUncertain;

  /// No description provided for @settingsPrivacyUnknownVisibility.
  ///
  /// In en, this message translates to:
  /// **'Unknown value'**
  String get settingsPrivacyUnknownVisibility;

  /// No description provided for @accountSecurityReloadStatus.
  ///
  /// In en, this message translates to:
  /// **'Reload status'**
  String get accountSecurityReloadStatus;

  /// No description provided for @accountSecurityStatusUnknown.
  ///
  /// In en, this message translates to:
  /// **'Status is unknown. Reload before managing two-factor authentication.'**
  String get accountSecurityStatusUnknown;

  /// No description provided for @accountSecurityStatusUnknownShort.
  ///
  /// In en, this message translates to:
  /// **'Unknown'**
  String get accountSecurityStatusUnknownShort;

  /// No description provided for @accountSecuritySetup2fa.
  ///
  /// In en, this message translates to:
  /// **'Setup Two-Factor Authentication'**
  String get accountSecuritySetup2fa;

  /// No description provided for @accountSecuritySetup2faHint.
  ///
  /// In en, this message translates to:
  /// **'Use an authenticator app like Google Authenticator'**
  String get accountSecuritySetup2faHint;

  /// No description provided for @accountSecuritySetupSecret.
  ///
  /// In en, this message translates to:
  /// **'Setup secret:'**
  String get accountSecuritySetupSecret;

  /// No description provided for @accountSecurityEnterCode.
  ///
  /// In en, this message translates to:
  /// **'Enter code'**
  String get accountSecurityEnterCode;

  /// No description provided for @accountSecurityEnabled.
  ///
  /// In en, this message translates to:
  /// **'2FA enabled'**
  String get accountSecurityEnabled;

  /// No description provided for @accountSecurityDisabled.
  ///
  /// In en, this message translates to:
  /// **'2FA disabled'**
  String get accountSecurityDisabled;

  /// No description provided for @accountSecurityTwoFactorEnabled.
  ///
  /// In en, this message translates to:
  /// **'Enabled. A code or recovery code is required to disable it.'**
  String get accountSecurityTwoFactorEnabled;

  /// No description provided for @accountSecurityTwoFactorDisabled.
  ///
  /// In en, this message translates to:
  /// **'Disabled. Verify your current password before setup.'**
  String get accountSecurityTwoFactorDisabled;

  /// No description provided for @accountSecurityCurrentPassword.
  ///
  /// In en, this message translates to:
  /// **'Current password'**
  String get accountSecurityCurrentPassword;

  /// No description provided for @accountSecurityStart2fa.
  ///
  /// In en, this message translates to:
  /// **'Start setup'**
  String get accountSecurityStart2fa;

  /// No description provided for @accountSecurityDisable2fa.
  ///
  /// In en, this message translates to:
  /// **'Disable 2FA'**
  String get accountSecurityDisable2fa;

  /// No description provided for @accountSecurityCodeOrRecovery.
  ///
  /// In en, this message translates to:
  /// **'Code or recovery code'**
  String get accountSecurityCodeOrRecovery;

  /// No description provided for @accountSecurityRecoveryCodes.
  ///
  /// In en, this message translates to:
  /// **'Recovery codes'**
  String get accountSecurityRecoveryCodes;

  /// No description provided for @accountSecurityRecoveryCodesHint.
  ///
  /// In en, this message translates to:
  /// **'Save these recovery codes securely. Each can be used only once.'**
  String get accountSecurityRecoveryCodesHint;

  /// No description provided for @accountSecurityRecoveryCodesCopyAll.
  ///
  /// In en, this message translates to:
  /// **'Copy all'**
  String get accountSecurityRecoveryCodesCopyAll;

  /// No description provided for @accountSecurityRecoveryCodesCopied.
  ///
  /// In en, this message translates to:
  /// **'Recovery codes copied'**
  String get accountSecurityRecoveryCodesCopied;

  /// No description provided for @accountSecurityStatusOn.
  ///
  /// In en, this message translates to:
  /// **'Enabled'**
  String get accountSecurityStatusOn;

  /// No description provided for @accountSecurityStatusOff.
  ///
  /// In en, this message translates to:
  /// **'Disabled'**
  String get accountSecurityStatusOff;

  /// No description provided for @accountSecurityPasswordRequired.
  ///
  /// In en, this message translates to:
  /// **'Enter your current password'**
  String get accountSecurityPasswordRequired;

  /// No description provided for @accountSecurityDisableRequired.
  ///
  /// In en, this message translates to:
  /// **'Enter your current password and code'**
  String get accountSecurityDisableRequired;

  /// No description provided for @accountSecurityChangeEmailTitle.
  ///
  /// In en, this message translates to:
  /// **'Change email'**
  String get accountSecurityChangeEmailTitle;

  /// No description provided for @accountSecurityChangeEmailHint.
  ///
  /// In en, this message translates to:
  /// **'Send a verification code to the new email before changing it.'**
  String get accountSecurityChangeEmailHint;

  /// No description provided for @accountSecurityNewEmail.
  ///
  /// In en, this message translates to:
  /// **'New email'**
  String get accountSecurityNewEmail;

  /// No description provided for @accountSecurityChangeEmail.
  ///
  /// In en, this message translates to:
  /// **'Change email'**
  String get accountSecurityChangeEmail;

  /// No description provided for @accountSecurityEmailRequired.
  ///
  /// In en, this message translates to:
  /// **'Enter the new email'**
  String get accountSecurityEmailRequired;

  /// No description provided for @accountSecurityEmailChangeRequired.
  ///
  /// In en, this message translates to:
  /// **'Enter the new email and verification code'**
  String get accountSecurityEmailChangeRequired;

  /// No description provided for @accountSecurityEmailChanged.
  ///
  /// In en, this message translates to:
  /// **'Email changed. Please sign in again'**
  String get accountSecurityEmailChanged;

  /// No description provided for @accountSecurityEmailCodeSent.
  ///
  /// In en, this message translates to:
  /// **'Verification code sent to the new email'**
  String get accountSecurityEmailCodeSent;

  /// No description provided for @accountSecurityEmailReloginHint.
  ///
  /// In en, this message translates to:
  /// **'You will need to sign in again after the change.'**
  String get accountSecurityEmailReloginHint;

  /// No description provided for @accountSecurityDeleteAccountTitle.
  ///
  /// In en, this message translates to:
  /// **'Delete account'**
  String get accountSecurityDeleteAccountTitle;

  /// No description provided for @accountSecurityDeleteAccountHint.
  ///
  /// In en, this message translates to:
  /// **'Deleting your account removes the current account and signs you out.'**
  String get accountSecurityDeleteAccountHint;

  /// No description provided for @accountSecurityDeleteConfirmation.
  ///
  /// In en, this message translates to:
  /// **'Type DELETE to confirm'**
  String get accountSecurityDeleteConfirmation;

  /// No description provided for @accountSecurityDeleteRequired.
  ///
  /// In en, this message translates to:
  /// **'Enter your current password and confirmation text'**
  String get accountSecurityDeleteRequired;

  /// No description provided for @accountSecurityAccountDeleted.
  ///
  /// In en, this message translates to:
  /// **'Account deleted'**
  String get accountSecurityAccountDeleted;

  /// No description provided for @accountSecurityDeleteAccount.
  ///
  /// In en, this message translates to:
  /// **'Delete account'**
  String get accountSecurityDeleteAccount;

  /// No description provided for @accountStatementsTitle.
  ///
  /// In en, this message translates to:
  /// **'Account statements'**
  String get accountStatementsTitle;

  /// No description provided for @accountStatementsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No statements'**
  String get accountStatementsEmpty;

  /// No description provided for @accountStatementsSubmitAppeal.
  ///
  /// In en, this message translates to:
  /// **'Submit appeal'**
  String get accountStatementsSubmitAppeal;

  /// No description provided for @accountStatementsAppealHint.
  ///
  /// In en, this message translates to:
  /// **'Tell us why you appeal...'**
  String get accountStatementsAppealHint;

  /// No description provided for @accountStatementsAppealSubmitted.
  ///
  /// In en, this message translates to:
  /// **'Appeal submitted'**
  String get accountStatementsAppealSubmitted;

  /// No description provided for @accountStatementsAppeal.
  ///
  /// In en, this message translates to:
  /// **'Appeal'**
  String get accountStatementsAppeal;

  /// No description provided for @termsTitle.
  ///
  /// In en, this message translates to:
  /// **'Terms of Service'**
  String get termsTitle;

  /// No description provided for @termsHeading.
  ///
  /// In en, this message translates to:
  /// **'NekoTribe Terms'**
  String get termsHeading;

  /// No description provided for @termsUpdated.
  ///
  /// In en, this message translates to:
  /// **'Last updated: 2025-07-16'**
  String get termsUpdated;

  /// No description provided for @termsAcceptanceTitle.
  ///
  /// In en, this message translates to:
  /// **'1. Acceptance'**
  String get termsAcceptanceTitle;

  /// No description provided for @termsAcceptanceBody.
  ///
  /// In en, this message translates to:
  /// **'By using NekoTribe, you agree to follow these terms and the community rules that keep the service safe.'**
  String get termsAcceptanceBody;

  /// No description provided for @termsAccountsTitle.
  ///
  /// In en, this message translates to:
  /// **'2. Accounts'**
  String get termsAccountsTitle;

  /// No description provided for @termsAccountsBody.
  ///
  /// In en, this message translates to:
  /// **'You are responsible for your account activity, credentials, and the information you choose to publish.'**
  String get termsAccountsBody;

  /// No description provided for @termsConductTitle.
  ///
  /// In en, this message translates to:
  /// **'3. Conduct'**
  String get termsConductTitle;

  /// No description provided for @termsConductBody.
  ///
  /// In en, this message translates to:
  /// **'Do not harass others, publish illegal content, abuse platform features, or evade moderation actions.'**
  String get termsConductBody;

  /// No description provided for @termsTerminationTitle.
  ///
  /// In en, this message translates to:
  /// **'4. Termination'**
  String get termsTerminationTitle;

  /// No description provided for @termsTerminationBody.
  ///
  /// In en, this message translates to:
  /// **'Accounts or content may be limited when they violate safety, legal, or platform integrity requirements.'**
  String get termsTerminationBody;

  /// No description provided for @termsQuestionsTitle.
  ///
  /// In en, this message translates to:
  /// **'5. Questions'**
  String get termsQuestionsTitle;

  /// No description provided for @termsQuestionsBody.
  ///
  /// In en, this message translates to:
  /// **'Use the feedback links in the About page or account statements flow if you need review or support.'**
  String get termsQuestionsBody;

  /// No description provided for @aboutTitle.
  ///
  /// In en, this message translates to:
  /// **'About NekoTribe'**
  String get aboutTitle;

  /// No description provided for @aboutDescription.
  ///
  /// In en, this message translates to:
  /// **'Publish posts, join groups, chat in real time, receive notifications, and moderate content. Sign in to ask questions or write with AI. Group administrators can draft updates, and moderators can review AI recommendations.'**
  String get aboutDescription;

  /// No description provided for @aboutAi.
  ///
  /// In en, this message translates to:
  /// **'AI assistants'**
  String get aboutAi;

  /// No description provided for @aboutAiKnowledge.
  ///
  /// In en, this message translates to:
  /// **'Knowledge Q&A'**
  String get aboutAiKnowledge;

  /// No description provided for @aboutAiKnowledgeSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Ask about public posts, comments, and platform rules.'**
  String get aboutAiKnowledgeSubtitle;

  /// No description provided for @aboutAiWriting.
  ///
  /// In en, this message translates to:
  /// **'AI writing'**
  String get aboutAiWriting;

  /// No description provided for @aboutAiWritingSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Draft, edit, or summarize content.'**
  String get aboutAiWritingSubtitle;

  /// No description provided for @aboutSocialFeed.
  ///
  /// In en, this message translates to:
  /// **'Social feed'**
  String get aboutSocialFeed;

  /// No description provided for @aboutGroups.
  ///
  /// In en, this message translates to:
  /// **'Groups'**
  String get aboutGroups;

  /// No description provided for @aboutChat.
  ///
  /// In en, this message translates to:
  /// **'Realtime chat'**
  String get aboutChat;

  /// No description provided for @aboutSafety.
  ///
  /// In en, this message translates to:
  /// **'Safety'**
  String get aboutSafety;

  /// No description provided for @aboutExplorePosts.
  ///
  /// In en, this message translates to:
  /// **'Explore posts'**
  String get aboutExplorePosts;

  /// No description provided for @aboutExplorePostsSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Browse public timeline and trending content.'**
  String get aboutExplorePostsSubtitle;

  /// No description provided for @aboutGroupsSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Open group discovery when you are signed in.'**
  String get aboutGroupsSubtitle;

  /// No description provided for @aboutTerms.
  ///
  /// In en, this message translates to:
  /// **'Terms'**
  String get aboutTerms;

  /// No description provided for @aboutTermsSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Read the NekoTribe service terms.'**
  String get aboutTermsSubtitle;

  /// No description provided for @aboutFeedback.
  ///
  /// In en, this message translates to:
  /// **'In-app feedback'**
  String get aboutFeedback;

  /// No description provided for @aboutFeedbackSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Submit bug reports, feature requests, or UX issues directly to the server.'**
  String get aboutFeedbackSubtitle;

  /// No description provided for @aboutFeedbackCategory.
  ///
  /// In en, this message translates to:
  /// **'Category'**
  String get aboutFeedbackCategory;

  /// No description provided for @aboutFeedbackCatBug.
  ///
  /// In en, this message translates to:
  /// **'Bug'**
  String get aboutFeedbackCatBug;

  /// No description provided for @aboutFeedbackCatFeature.
  ///
  /// In en, this message translates to:
  /// **'Feature'**
  String get aboutFeedbackCatFeature;

  /// No description provided for @aboutFeedbackCatUx.
  ///
  /// In en, this message translates to:
  /// **'UX'**
  String get aboutFeedbackCatUx;

  /// No description provided for @aboutFeedbackCatOther.
  ///
  /// In en, this message translates to:
  /// **'Other'**
  String get aboutFeedbackCatOther;

  /// No description provided for @aboutFeedbackSubject.
  ///
  /// In en, this message translates to:
  /// **'Subject'**
  String get aboutFeedbackSubject;

  /// No description provided for @aboutFeedbackSubjectHint.
  ///
  /// In en, this message translates to:
  /// **'Summarize the issue or idea in one line'**
  String get aboutFeedbackSubjectHint;

  /// No description provided for @aboutFeedbackMessage.
  ///
  /// In en, this message translates to:
  /// **'Details'**
  String get aboutFeedbackMessage;

  /// No description provided for @aboutFeedbackMessageHint.
  ///
  /// In en, this message translates to:
  /// **'Share reproduction steps or expected behavior (at least 5 characters)'**
  String get aboutFeedbackMessageHint;

  /// No description provided for @aboutFeedbackSubmit.
  ///
  /// In en, this message translates to:
  /// **'Submit feedback'**
  String get aboutFeedbackSubmit;

  /// No description provided for @aboutFeedbackSubmitted.
  ///
  /// In en, this message translates to:
  /// **'Feedback saved to server'**
  String get aboutFeedbackSubmitted;

  /// No description provided for @aboutFeedbackFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to submit feedback. Please try again.'**
  String get aboutFeedbackFailed;

  /// No description provided for @aboutFeedbackSignIn.
  ///
  /// In en, this message translates to:
  /// **'Sign in to submit in-app feedback and view your submission history.'**
  String get aboutFeedbackSignIn;

  /// No description provided for @aboutFeedbackHistory.
  ///
  /// In en, this message translates to:
  /// **'My submissions'**
  String get aboutFeedbackHistory;

  /// No description provided for @aboutFeedbackEmpty.
  ///
  /// In en, this message translates to:
  /// **'No in-app feedback submitted yet.'**
  String get aboutFeedbackEmpty;

  /// No description provided for @aboutFeedbackStatusOpen.
  ///
  /// In en, this message translates to:
  /// **'Open'**
  String get aboutFeedbackStatusOpen;

  /// No description provided for @aboutFeedbackStatusAcknowledged.
  ///
  /// In en, this message translates to:
  /// **'Acknowledged'**
  String get aboutFeedbackStatusAcknowledged;

  /// No description provided for @aboutFeedbackStatusResolved.
  ///
  /// In en, this message translates to:
  /// **'Resolved'**
  String get aboutFeedbackStatusResolved;

  /// No description provided for @billingCurrentPlan.
  ///
  /// In en, this message translates to:
  /// **'Current plan'**
  String get billingCurrentPlan;

  /// No description provided for @billingFree.
  ///
  /// In en, this message translates to:
  /// **'Free'**
  String get billingFree;

  /// No description provided for @billingNextDate.
  ///
  /// In en, this message translates to:
  /// **'Next billing date'**
  String get billingNextDate;

  /// No description provided for @billingStatus.
  ///
  /// In en, this message translates to:
  /// **'Billing status'**
  String get billingStatus;

  /// No description provided for @billingActive.
  ///
  /// In en, this message translates to:
  /// **'Active'**
  String get billingActive;

  /// No description provided for @billingPending.
  ///
  /// In en, this message translates to:
  /// **'Pending'**
  String get billingPending;

  /// No description provided for @billingPaid.
  ///
  /// In en, this message translates to:
  /// **'Paid'**
  String get billingPaid;

  /// No description provided for @billingHistory.
  ///
  /// In en, this message translates to:
  /// **'Billing history'**
  String get billingHistory;

  /// No description provided for @billingDemoNotice.
  ///
  /// In en, this message translates to:
  /// **'Demo data aligned with web; not real charges'**
  String get billingDemoNotice;

  /// No description provided for @proWorkspace.
  ///
  /// In en, this message translates to:
  /// **'Upgrade-ready workspace'**
  String get proWorkspace;

  /// No description provided for @proDescription.
  ///
  /// In en, this message translates to:
  /// **'NekoTribe Pro surfaces AI assistance, realtime collaboration, advanced safety tooling, and higher operational limits when billing is enabled.'**
  String get proDescription;

  /// No description provided for @proAiTitle.
  ///
  /// In en, this message translates to:
  /// **'AI sentiment workflows'**
  String get proAiTitle;

  /// No description provided for @proAiSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Tune model output from account settings and composer flows.'**
  String get proAiSubtitle;

  /// No description provided for @proRealtimeTitle.
  ///
  /// In en, this message translates to:
  /// **'Realtime community tools'**
  String get proRealtimeTitle;

  /// No description provided for @proRealtimeSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Direct messages and group channels stay available on every platform.'**
  String get proRealtimeSubtitle;

  /// No description provided for @proSafetyTitle.
  ///
  /// In en, this message translates to:
  /// **'Safety dashboard'**
  String get proSafetyTitle;

  /// No description provided for @proSafetySubtitle.
  ///
  /// In en, this message translates to:
  /// **'Moderation queues, appeals, and reports share one mobile-friendly surface.'**
  String get proSafetySubtitle;

  /// No description provided for @proViewBilling.
  ///
  /// In en, this message translates to:
  /// **'View billing'**
  String get proViewBilling;

  /// No description provided for @proDemoNotice.
  ///
  /// In en, this message translates to:
  /// **'Feature overview; payments not enabled'**
  String get proDemoNotice;

  /// No description provided for @moderationTitle.
  ///
  /// In en, this message translates to:
  /// **'Moderation'**
  String get moderationTitle;

  /// No description provided for @moderationPending.
  ///
  /// In en, this message translates to:
  /// **'Pending'**
  String get moderationPending;

  /// No description provided for @moderationApproved.
  ///
  /// In en, this message translates to:
  /// **'Approved'**
  String get moderationApproved;

  /// No description provided for @moderationRejected.
  ///
  /// In en, this message translates to:
  /// **'Rejected'**
  String get moderationRejected;

  /// No description provided for @moderationTabsOverview.
  ///
  /// In en, this message translates to:
  /// **'Overview'**
  String get moderationTabsOverview;

  /// No description provided for @moderationAiOpsTitle.
  ///
  /// In en, this message translates to:
  /// **'AI operations'**
  String get moderationAiOpsTitle;

  /// No description provided for @moderationAiOpsBackend.
  ///
  /// In en, this message translates to:
  /// **'Backend'**
  String get moderationAiOpsBackend;

  /// No description provided for @moderationAiOpsRevision.
  ///
  /// In en, this message translates to:
  /// **'Revision'**
  String get moderationAiOpsRevision;

  /// No description provided for @moderationAiOpsQuota.
  ///
  /// In en, this message translates to:
  /// **'Service quota'**
  String get moderationAiOpsQuota;

  /// No description provided for @moderationAiOpsIndex.
  ///
  /// In en, this message translates to:
  /// **'Knowledge index'**
  String get moderationAiOpsIndex;

  /// No description provided for @moderationAiOpsPoints.
  ///
  /// In en, this message translates to:
  /// **'Vector points'**
  String get moderationAiOpsPoints;

  /// No description provided for @moderationAiOpsFeedback.
  ///
  /// In en, this message translates to:
  /// **'Moderation feedback by model version'**
  String get moderationAiOpsFeedback;

  /// No description provided for @moderationAiOpsUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Unavailable'**
  String get moderationAiOpsUnavailable;

  /// No description provided for @moderationAiOpsKnowledge.
  ///
  /// In en, this message translates to:
  /// **'Knowledge'**
  String get moderationAiOpsKnowledge;

  /// No description provided for @moderationAiOpsWriting.
  ///
  /// In en, this message translates to:
  /// **'Writing'**
  String get moderationAiOpsWriting;

  /// No description provided for @moderationAiOpsGroup.
  ///
  /// In en, this message translates to:
  /// **'Group operations'**
  String get moderationAiOpsGroup;

  /// No description provided for @moderationAiOpsModeration.
  ///
  /// In en, this message translates to:
  /// **'Moderation'**
  String get moderationAiOpsModeration;

  /// No description provided for @moderationAiOpsUnconfigured.
  ///
  /// In en, this message translates to:
  /// **'Unconfigured'**
  String get moderationAiOpsUnconfigured;

  /// No description provided for @moderationAiOpsMissingCredential.
  ///
  /// In en, this message translates to:
  /// **'Credential unavailable'**
  String get moderationAiOpsMissingCredential;

  /// No description provided for @moderationAiOpsUnreachable.
  ///
  /// In en, this message translates to:
  /// **'Provider unreachable'**
  String get moderationAiOpsUnreachable;

  /// No description provided for @moderationAiOpsModelUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Model unavailable'**
  String get moderationAiOpsModelUnavailable;

  /// No description provided for @moderationAiOpsReady.
  ///
  /// In en, this message translates to:
  /// **'Ready'**
  String get moderationAiOpsReady;

  /// No description provided for @moderationAiOpsSyncing.
  ///
  /// In en, this message translates to:
  /// **'Syncing'**
  String get moderationAiOpsSyncing;

  /// No description provided for @moderationAiOpsPruning.
  ///
  /// In en, this message translates to:
  /// **'Pruning'**
  String get moderationAiOpsPruning;

  /// No description provided for @moderationAiOpsWaiting.
  ///
  /// In en, this message translates to:
  /// **'Waiting'**
  String get moderationAiOpsWaiting;

  /// No description provided for @moderationAiOpsStopped.
  ///
  /// In en, this message translates to:
  /// **'Stopped'**
  String get moderationAiOpsStopped;

  /// No description provided for @moderationAiOpsHelpful.
  ///
  /// In en, this message translates to:
  /// **'Helpful'**
  String get moderationAiOpsHelpful;

  /// No description provided for @moderationAiOpsIncorrect.
  ///
  /// In en, this message translates to:
  /// **'Incorrect'**
  String get moderationAiOpsIncorrect;

  /// No description provided for @moderationAiOpsInsufficient.
  ///
  /// In en, this message translates to:
  /// **'Insufficient'**
  String get moderationAiOpsInsufficient;

  /// No description provided for @moderationTabsContent.
  ///
  /// In en, this message translates to:
  /// **'Content'**
  String get moderationTabsContent;

  /// No description provided for @moderationTabsReports.
  ///
  /// In en, this message translates to:
  /// **'Reports'**
  String get moderationTabsReports;

  /// No description provided for @moderationTabsUsers.
  ///
  /// In en, this message translates to:
  /// **'Users'**
  String get moderationTabsUsers;

  /// No description provided for @moderationTabsAppeals.
  ///
  /// In en, this message translates to:
  /// **'Appeals'**
  String get moderationTabsAppeals;

  /// No description provided for @moderationTabsSettings.
  ///
  /// In en, this message translates to:
  /// **'Settings'**
  String get moderationTabsSettings;

  /// No description provided for @moderationStatsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No stats'**
  String get moderationStatsEmpty;

  /// No description provided for @moderationStatsPending.
  ///
  /// In en, this message translates to:
  /// **'Pending'**
  String get moderationStatsPending;

  /// No description provided for @moderationStatsApproved.
  ///
  /// In en, this message translates to:
  /// **'Approved'**
  String get moderationStatsApproved;

  /// No description provided for @moderationStatsRejected.
  ///
  /// In en, this message translates to:
  /// **'Rejected'**
  String get moderationStatsRejected;

  /// No description provided for @moderationStatsFlagged.
  ///
  /// In en, this message translates to:
  /// **'Flagged'**
  String get moderationStatsFlagged;

  /// No description provided for @moderationStatsTodayProcessed.
  ///
  /// In en, this message translates to:
  /// **'Today processed'**
  String get moderationStatsTodayProcessed;

  /// No description provided for @moderationStatsOpenReports.
  ///
  /// In en, this message translates to:
  /// **'Open reports'**
  String get moderationStatsOpenReports;

  /// No description provided for @moderationStatsAvgMinutes.
  ///
  /// In en, this message translates to:
  /// **'Avg minutes'**
  String get moderationStatsAvgMinutes;

  /// No description provided for @moderationStatsAppealSuccess.
  ///
  /// In en, this message translates to:
  /// **'Appeal success'**
  String get moderationStatsAppealSuccess;

  /// No description provided for @moderationContentEmpty.
  ///
  /// In en, this message translates to:
  /// **'No content records'**
  String get moderationContentEmpty;

  /// No description provided for @moderationContentFilters.
  ///
  /// In en, this message translates to:
  /// **'Filter cases'**
  String get moderationContentFilters;

  /// No description provided for @moderationContentSearch.
  ///
  /// In en, this message translates to:
  /// **'Search posts or authors'**
  String get moderationContentSearch;

  /// No description provided for @moderationContentFilterStatus.
  ///
  /// In en, this message translates to:
  /// **'Case status'**
  String get moderationContentFilterStatus;

  /// No description provided for @moderationContentFilterPriority.
  ///
  /// In en, this message translates to:
  /// **'Priority'**
  String get moderationContentFilterPriority;

  /// No description provided for @moderationContentFilterReason.
  ///
  /// In en, this message translates to:
  /// **'Report reason'**
  String get moderationContentFilterReason;

  /// No description provided for @moderationContentFilterDate.
  ///
  /// In en, this message translates to:
  /// **'Reported date'**
  String get moderationContentFilterDate;

  /// No description provided for @moderationContentFilterSort.
  ///
  /// In en, this message translates to:
  /// **'Sort'**
  String get moderationContentFilterSort;

  /// No description provided for @moderationContentOptionPending.
  ///
  /// In en, this message translates to:
  /// **'Pending'**
  String get moderationContentOptionPending;

  /// No description provided for @moderationContentOptionApproved.
  ///
  /// In en, this message translates to:
  /// **'Approved'**
  String get moderationContentOptionApproved;

  /// No description provided for @moderationContentOptionRejected.
  ///
  /// In en, this message translates to:
  /// **'Rejected'**
  String get moderationContentOptionRejected;

  /// No description provided for @moderationContentOptionFlagged.
  ///
  /// In en, this message translates to:
  /// **'Flagged'**
  String get moderationContentOptionFlagged;

  /// No description provided for @moderationContentOptionRemoved.
  ///
  /// In en, this message translates to:
  /// **'Removed'**
  String get moderationContentOptionRemoved;

  /// No description provided for @moderationContentOptionRestored.
  ///
  /// In en, this message translates to:
  /// **'Restored'**
  String get moderationContentOptionRestored;

  /// No description provided for @moderationContentOptionLow.
  ///
  /// In en, this message translates to:
  /// **'Low'**
  String get moderationContentOptionLow;

  /// No description provided for @moderationContentOptionNormal.
  ///
  /// In en, this message translates to:
  /// **'Normal'**
  String get moderationContentOptionNormal;

  /// No description provided for @moderationContentOptionHigh.
  ///
  /// In en, this message translates to:
  /// **'High'**
  String get moderationContentOptionHigh;

  /// No description provided for @moderationContentOptionUrgent.
  ///
  /// In en, this message translates to:
  /// **'Urgent'**
  String get moderationContentOptionUrgent;

  /// No description provided for @moderationContentOptionToday.
  ///
  /// In en, this message translates to:
  /// **'Today'**
  String get moderationContentOptionToday;

  /// No description provided for @moderationContentOptionYesterday.
  ///
  /// In en, this message translates to:
  /// **'Yesterday'**
  String get moderationContentOptionYesterday;

  /// No description provided for @moderationContentOptionWeek.
  ///
  /// In en, this message translates to:
  /// **'Last 7 days'**
  String get moderationContentOptionWeek;

  /// No description provided for @moderationContentOptionMonth.
  ///
  /// In en, this message translates to:
  /// **'Last 30 days'**
  String get moderationContentOptionMonth;

  /// No description provided for @moderationContentOptionNewest.
  ///
  /// In en, this message translates to:
  /// **'Newest first'**
  String get moderationContentOptionNewest;

  /// No description provided for @moderationContentOptionOldest.
  ///
  /// In en, this message translates to:
  /// **'Oldest first'**
  String get moderationContentOptionOldest;

  /// No description provided for @moderationContentOptionMostReports.
  ///
  /// In en, this message translates to:
  /// **'Most reported'**
  String get moderationContentOptionMostReports;

  /// No description provided for @moderationContentOptionMostEngagement.
  ///
  /// In en, this message translates to:
  /// **'Most engagement'**
  String get moderationContentOptionMostEngagement;

  /// No description provided for @moderationContentReports.
  ///
  /// In en, this message translates to:
  /// **'Reports'**
  String get moderationContentReports;

  /// No description provided for @moderationContentSentiment.
  ///
  /// In en, this message translates to:
  /// **'Sentiment: {label} · {confidence}'**
  String moderationContentSentiment({
    required String confidence,
    required String label,
  });

  /// No description provided for @moderationContentSentimentNegative.
  ///
  /// In en, this message translates to:
  /// **'Negative'**
  String get moderationContentSentimentNegative;

  /// No description provided for @moderationContentSentimentNeutral.
  ///
  /// In en, this message translates to:
  /// **'Neutral'**
  String get moderationContentSentimentNeutral;

  /// No description provided for @moderationContentSentimentPositive.
  ///
  /// In en, this message translates to:
  /// **'Positive'**
  String get moderationContentSentimentPositive;

  /// No description provided for @moderationReject.
  ///
  /// In en, this message translates to:
  /// **'Reject'**
  String get moderationReject;

  /// No description provided for @moderationApprove.
  ///
  /// In en, this message translates to:
  /// **'Approve'**
  String get moderationApprove;

  /// No description provided for @moderationBulkTitle.
  ///
  /// In en, this message translates to:
  /// **'Moderate selected posts'**
  String get moderationBulkTitle;

  /// No description provided for @moderationAssignmentOwner.
  ///
  /// In en, this message translates to:
  /// **'Assigned to'**
  String get moderationAssignmentOwner;

  /// No description provided for @moderationAssignmentUnassigned.
  ///
  /// In en, this message translates to:
  /// **'Unassigned'**
  String get moderationAssignmentUnassigned;

  /// No description provided for @moderationAssignmentClaim.
  ///
  /// In en, this message translates to:
  /// **'Claim case'**
  String get moderationAssignmentClaim;

  /// No description provided for @moderationAssignmentRelease.
  ///
  /// In en, this message translates to:
  /// **'Release case'**
  String get moderationAssignmentRelease;

  /// No description provided for @moderationAssignmentClaimDone.
  ///
  /// In en, this message translates to:
  /// **'Case claimed'**
  String get moderationAssignmentClaimDone;

  /// No description provided for @moderationAssignmentReleaseDone.
  ///
  /// In en, this message translates to:
  /// **'Case released'**
  String get moderationAssignmentReleaseDone;

  /// No description provided for @moderationBulkSelected.
  ///
  /// In en, this message translates to:
  /// **'Selected posts'**
  String get moderationBulkSelected;

  /// No description provided for @moderationBulkSelectPost.
  ///
  /// In en, this message translates to:
  /// **'Select post'**
  String get moderationBulkSelectPost;

  /// No description provided for @moderationBulkAction.
  ///
  /// In en, this message translates to:
  /// **'Moderation action'**
  String get moderationBulkAction;

  /// No description provided for @moderationBulkNote.
  ///
  /// In en, this message translates to:
  /// **'Note'**
  String get moderationBulkNote;

  /// No description provided for @moderationBulkNoteTooLong.
  ///
  /// In en, this message translates to:
  /// **'Use at most 1,000 UTF-8 bytes'**
  String get moderationBulkNoteTooLong;

  /// No description provided for @moderationBulkApprove.
  ///
  /// In en, this message translates to:
  /// **'Approve reports and take posts down'**
  String get moderationBulkApprove;

  /// No description provided for @moderationBulkReject.
  ///
  /// In en, this message translates to:
  /// **'Reject reports and restore posts'**
  String get moderationBulkReject;

  /// No description provided for @moderationBulkFlag.
  ///
  /// In en, this message translates to:
  /// **'Flag for review'**
  String get moderationBulkFlag;

  /// No description provided for @moderationBulkRemove.
  ///
  /// In en, this message translates to:
  /// **'Take posts down'**
  String get moderationBulkRemove;

  /// No description provided for @moderationBulkRestore.
  ///
  /// In en, this message translates to:
  /// **'Restore posts'**
  String get moderationBulkRestore;

  /// No description provided for @moderationBulkProcessed.
  ///
  /// In en, this message translates to:
  /// **'Posts processed'**
  String get moderationBulkProcessed;

  /// No description provided for @moderationReportsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No open reports'**
  String get moderationReportsEmpty;

  /// No description provided for @moderationReportsEmptyResolved.
  ///
  /// In en, this message translates to:
  /// **'No resolved reports'**
  String get moderationReportsEmptyResolved;

  /// No description provided for @moderationReportsFilterOpen.
  ///
  /// In en, this message translates to:
  /// **'Pending'**
  String get moderationReportsFilterOpen;

  /// No description provided for @moderationReportsFilterResolved.
  ///
  /// In en, this message translates to:
  /// **'Resolved'**
  String get moderationReportsFilterResolved;

  /// No description provided for @moderationReportsDismiss.
  ///
  /// In en, this message translates to:
  /// **'Dismiss report'**
  String get moderationReportsDismiss;

  /// No description provided for @moderationReportsResolve.
  ///
  /// In en, this message translates to:
  /// **'Resolve report'**
  String get moderationReportsResolve;

  /// No description provided for @moderationReportsReopen.
  ///
  /// In en, this message translates to:
  /// **'Reopen'**
  String get moderationReportsReopen;

  /// No description provided for @moderationUsersSearch.
  ///
  /// In en, this message translates to:
  /// **'Search users'**
  String get moderationUsersSearch;

  /// No description provided for @moderationUsersActive.
  ///
  /// In en, this message translates to:
  /// **'Active'**
  String get moderationUsersActive;

  /// No description provided for @moderationUsersSuspended.
  ///
  /// In en, this message translates to:
  /// **'Suspended'**
  String get moderationUsersSuspended;

  /// No description provided for @moderationUsersDisabled.
  ///
  /// In en, this message translates to:
  /// **'Disabled'**
  String get moderationUsersDisabled;

  /// No description provided for @moderationUsersPending.
  ///
  /// In en, this message translates to:
  /// **'Pending'**
  String get moderationUsersPending;

  /// No description provided for @moderationUsersSortNewest.
  ///
  /// In en, this message translates to:
  /// **'Newest first'**
  String get moderationUsersSortNewest;

  /// No description provided for @moderationUsersSortOldest.
  ///
  /// In en, this message translates to:
  /// **'Oldest first'**
  String get moderationUsersSortOldest;

  /// No description provided for @moderationUsersSortReports.
  ///
  /// In en, this message translates to:
  /// **'Most reported'**
  String get moderationUsersSortReports;

  /// No description provided for @moderationUsersEmpty.
  ///
  /// In en, this message translates to:
  /// **'No users'**
  String get moderationUsersEmpty;

  /// No description provided for @moderationUsersReports.
  ///
  /// In en, this message translates to:
  /// **'reports'**
  String get moderationUsersReports;

  /// No description provided for @moderationUsersRestriction.
  ///
  /// In en, this message translates to:
  /// **'restriction'**
  String get moderationUsersRestriction;

  /// No description provided for @moderationUsersReasonNote.
  ///
  /// In en, this message translates to:
  /// **'Reason / note'**
  String get moderationUsersReasonNote;

  /// No description provided for @moderationUsersDurationHours.
  ///
  /// In en, this message translates to:
  /// **'Duration hours'**
  String get moderationUsersDurationHours;

  /// No description provided for @moderationUsersDurationDefault.
  ///
  /// In en, this message translates to:
  /// **'Leave blank to use the default'**
  String get moderationUsersDurationDefault;

  /// No description provided for @moderationUsersDurationInvalid.
  ///
  /// In en, this message translates to:
  /// **'Enter a valid whole number of hours.'**
  String get moderationUsersDurationInvalid;

  /// No description provided for @moderationUsersAddNote.
  ///
  /// In en, this message translates to:
  /// **'Add note'**
  String get moderationUsersAddNote;

  /// No description provided for @moderationUsersBan.
  ///
  /// In en, this message translates to:
  /// **'Ban'**
  String get moderationUsersBan;

  /// No description provided for @moderationUsersUnban.
  ///
  /// In en, this message translates to:
  /// **'Unban'**
  String get moderationUsersUnban;

  /// No description provided for @moderationUsersMute.
  ///
  /// In en, this message translates to:
  /// **'Mute'**
  String get moderationUsersMute;

  /// No description provided for @moderationUsersUnmute.
  ///
  /// In en, this message translates to:
  /// **'Unmute'**
  String get moderationUsersUnmute;

  /// No description provided for @moderationAppealsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No appeals found'**
  String get moderationAppealsEmpty;

  /// No description provided for @moderationAppealsApprove.
  ///
  /// In en, this message translates to:
  /// **'Approve appeal'**
  String get moderationAppealsApprove;

  /// No description provided for @moderationAppealsReject.
  ///
  /// In en, this message translates to:
  /// **'Reject appeal'**
  String get moderationAppealsReject;

  /// No description provided for @moderationAppealsResponseHint.
  ///
  /// In en, this message translates to:
  /// **'Optional admin response'**
  String get moderationAppealsResponseHint;

  /// No description provided for @moderationSettingsTitle.
  ///
  /// In en, this message translates to:
  /// **'Moderation Settings'**
  String get moderationSettingsTitle;

  /// No description provided for @moderationSettingsDescription.
  ///
  /// In en, this message translates to:
  /// **'Configure automation thresholds, workflow constraints, and default penalties.'**
  String get moderationSettingsDescription;

  /// No description provided for @moderationSettingsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No moderation settings'**
  String get moderationSettingsEmpty;

  /// No description provided for @moderationSettingsSaved.
  ///
  /// In en, this message translates to:
  /// **'Moderation settings saved'**
  String get moderationSettingsSaved;

  /// No description provided for @moderationSettingsDefinitionsAutoHideReportThresholdLabel.
  ///
  /// In en, this message translates to:
  /// **'Report escalation threshold'**
  String get moderationSettingsDefinitionsAutoHideReportThresholdLabel;

  /// No description provided for @moderationSettingsDefinitionsAutoHideReportThresholdDescription.
  ///
  /// In en, this message translates to:
  /// **'Raise content review priority when this many distinct people have open reports. Set to 0 to disable.'**
  String get moderationSettingsDefinitionsAutoHideReportThresholdDescription;

  /// No description provided for @moderationSettingsDefinitionsRequireNoteOnRejectLabel.
  ///
  /// In en, this message translates to:
  /// **'Require rejection note'**
  String get moderationSettingsDefinitionsRequireNoteOnRejectLabel;

  /// No description provided for @moderationSettingsDefinitionsRequireNoteOnRejectDescription.
  ///
  /// In en, this message translates to:
  /// **'Moderators should leave a note when rejecting or removing content.'**
  String get moderationSettingsDefinitionsRequireNoteOnRejectDescription;

  /// No description provided for @moderationSettingsDefinitionsAllowModeratorClaimLabel.
  ///
  /// In en, this message translates to:
  /// **'Allow queue claiming'**
  String get moderationSettingsDefinitionsAllowModeratorClaimLabel;

  /// No description provided for @moderationSettingsDefinitionsAllowModeratorClaimDescription.
  ///
  /// In en, this message translates to:
  /// **'Moderators can claim and release records in the moderation queue.'**
  String get moderationSettingsDefinitionsAllowModeratorClaimDescription;

  /// No description provided for @moderationSettingsDefinitionsDefaultMuteHoursLabel.
  ///
  /// In en, this message translates to:
  /// **'Default mute duration'**
  String get moderationSettingsDefinitionsDefaultMuteHoursLabel;

  /// No description provided for @moderationSettingsDefinitionsDefaultMuteHoursDescription.
  ///
  /// In en, this message translates to:
  /// **'Default number of hours for user mute actions.'**
  String get moderationSettingsDefinitionsDefaultMuteHoursDescription;

  /// No description provided for @sentimentTitle.
  ///
  /// In en, this message translates to:
  /// **'Sentiment'**
  String get sentimentTitle;

  /// No description provided for @sentimentPredict.
  ///
  /// In en, this message translates to:
  /// **'Analyze'**
  String get sentimentPredict;

  /// No description provided for @sentimentActionsPredict.
  ///
  /// In en, this message translates to:
  /// **'AI sentiment'**
  String get sentimentActionsPredict;

  /// No description provided for @sentimentActionsRetryPredict.
  ///
  /// In en, this message translates to:
  /// **'Analyze again'**
  String get sentimentActionsRetryPredict;

  /// No description provided for @sentimentIntro.
  ///
  /// In en, this message translates to:
  /// **'Analyze sentiment of text using SentimentFlow models.'**
  String get sentimentIntro;

  /// No description provided for @sentimentDisabled.
  ///
  /// In en, this message translates to:
  /// **'SentimentFlow is not enabled on this server.'**
  String get sentimentDisabled;

  /// No description provided for @sentimentPredictionTitle.
  ///
  /// In en, this message translates to:
  /// **'AI sentiment'**
  String get sentimentPredictionTitle;

  /// No description provided for @sentimentPredictionLoading.
  ///
  /// In en, this message translates to:
  /// **'Analyzing text...'**
  String get sentimentPredictionLoading;

  /// No description provided for @sentimentPredictionIntegrationDisabled.
  ///
  /// In en, this message translates to:
  /// **'SentimentFlow is disabled or not configured.'**
  String get sentimentPredictionIntegrationDisabled;

  /// No description provided for @sentimentPredictionEmptyText.
  ///
  /// In en, this message translates to:
  /// **'Enter text to analyze.'**
  String get sentimentPredictionEmptyText;

  /// No description provided for @sentimentPredictionFailed.
  ///
  /// In en, this message translates to:
  /// **'Sentiment analysis failed'**
  String get sentimentPredictionFailed;

  /// No description provided for @sentimentPredictionDisabledTitle.
  ///
  /// In en, this message translates to:
  /// **'AI sentiment is disabled for this account'**
  String get sentimentPredictionDisabledTitle;

  /// No description provided for @sentimentPredictionDisabledDescription.
  ///
  /// In en, this message translates to:
  /// **'Enable SentimentFlow preferences in account settings first.'**
  String get sentimentPredictionDisabledDescription;

  /// No description provided for @sentimentPredictionPrimaryLabel.
  ///
  /// In en, this message translates to:
  /// **'Primary sentiment'**
  String get sentimentPredictionPrimaryLabel;

  /// No description provided for @sentimentPredictionConfidence.
  ///
  /// In en, this message translates to:
  /// **'Confidence'**
  String get sentimentPredictionConfidence;

  /// No description provided for @sentimentPredictionModel.
  ///
  /// In en, this message translates to:
  /// **'Model'**
  String get sentimentPredictionModel;

  /// No description provided for @sentimentPredictionTiming.
  ///
  /// In en, this message translates to:
  /// **'Timing'**
  String get sentimentPredictionTiming;

  /// No description provided for @sentimentModel.
  ///
  /// In en, this message translates to:
  /// **'Model'**
  String get sentimentModel;

  /// No description provided for @sentimentTextToAnalyze.
  ///
  /// In en, this message translates to:
  /// **'Text to analyze'**
  String get sentimentTextToAnalyze;

  /// No description provided for @sentimentTextHint.
  ///
  /// In en, this message translates to:
  /// **'Enter the content you want to analyze…'**
  String get sentimentTextHint;

  /// No description provided for @sentimentReturnProbs.
  ///
  /// In en, this message translates to:
  /// **'Return probabilities'**
  String get sentimentReturnProbs;

  /// No description provided for @sentimentReturnProbsHint.
  ///
  /// In en, this message translates to:
  /// **'Include per-class probability distribution.'**
  String get sentimentReturnProbsHint;

  /// No description provided for @sentimentIncludeMetadata.
  ///
  /// In en, this message translates to:
  /// **'Include metadata'**
  String get sentimentIncludeMetadata;

  /// No description provided for @sentimentIncludeMetadataHint.
  ///
  /// In en, this message translates to:
  /// **'Attach inference details from the model.'**
  String get sentimentIncludeMetadataHint;

  /// No description provided for @sentimentResult.
  ///
  /// In en, this message translates to:
  /// **'Result'**
  String get sentimentResult;

  /// No description provided for @sentimentConfidence.
  ///
  /// In en, this message translates to:
  /// **'Confidence'**
  String get sentimentConfidence;

  /// No description provided for @sentimentProbabilities.
  ///
  /// In en, this message translates to:
  /// **'Probabilities'**
  String get sentimentProbabilities;

  /// No description provided for @sentimentMetadata.
  ///
  /// In en, this message translates to:
  /// **'Metadata'**
  String get sentimentMetadata;

  /// No description provided for @endpointTitle.
  ///
  /// In en, this message translates to:
  /// **'Server endpoint'**
  String get endpointTitle;

  /// No description provided for @endpointCurrent.
  ///
  /// In en, this message translates to:
  /// **'Current endpoint'**
  String get endpointCurrent;

  /// No description provided for @endpointPresets.
  ///
  /// In en, this message translates to:
  /// **'Presets'**
  String get endpointPresets;

  /// No description provided for @endpointCustomSection.
  ///
  /// In en, this message translates to:
  /// **'Custom endpoint'**
  String get endpointCustomSection;

  /// No description provided for @endpointCustom.
  ///
  /// In en, this message translates to:
  /// **'Custom'**
  String get endpointCustom;

  /// No description provided for @endpointApplyCustom.
  ///
  /// In en, this message translates to:
  /// **'Save custom'**
  String get endpointApplyCustom;

  /// No description provided for @endpointUseSameOrigin.
  ///
  /// In en, this message translates to:
  /// **'Use API origin for realtime and files'**
  String get endpointUseSameOrigin;

  /// No description provided for @endpointFollowsApi.
  ///
  /// In en, this message translates to:
  /// **'Follows the API address'**
  String get endpointFollowsApi;

  /// No description provided for @endpointMixedTransport.
  ///
  /// In en, this message translates to:
  /// **'This page uses HTTPS. Use HTTPS for the remote API and media, and WSS for realtime.'**
  String get endpointMixedTransport;

  /// No description provided for @endpointInvalidAddresses.
  ///
  /// In en, this message translates to:
  /// **'Use HTTP or HTTPS for API and files, and WS or WSS for realtime. Omit credentials, query strings, and fragments.'**
  String get endpointInvalidAddresses;

  /// No description provided for @endpointSaveFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not save the endpoint. Try again.'**
  String get endpointSaveFailed;

  /// No description provided for @endpointCheckReadiness.
  ///
  /// In en, this message translates to:
  /// **'Check API and media'**
  String get endpointCheckReadiness;

  /// No description provided for @endpointReadinessChecking.
  ///
  /// In en, this message translates to:
  /// **'Checking API and media…'**
  String get endpointReadinessChecking;

  /// No description provided for @endpointReadinessReady.
  ///
  /// In en, this message translates to:
  /// **'The API is ready.'**
  String get endpointReadinessReady;

  /// No description provided for @endpointReadinessUnavailable.
  ///
  /// In en, this message translates to:
  /// **'The service responded but is not ready.'**
  String get endpointReadinessUnavailable;

  /// No description provided for @endpointReadinessUnsupported.
  ///
  /// In en, this message translates to:
  /// **'The readiness response was unexpected. Check the API base URL and proxy prefix.'**
  String get endpointReadinessUnsupported;

  /// No description provided for @endpointReadinessUnreachable.
  ///
  /// In en, this message translates to:
  /// **'Could not read backend readiness. Check the address and network.'**
  String get endpointReadinessUnreachable;

  /// No description provided for @endpointMediaReadinessReady.
  ///
  /// In en, this message translates to:
  /// **'Public media is reachable.'**
  String get endpointMediaReadinessReady;

  /// No description provided for @endpointMediaReadinessUnavailable.
  ///
  /// In en, this message translates to:
  /// **'The media service is unavailable.'**
  String get endpointMediaReadinessUnavailable;

  /// No description provided for @endpointMediaReadinessUnsupported.
  ///
  /// In en, this message translates to:
  /// **'This media address did not return a compatible default avatar.'**
  String get endpointMediaReadinessUnsupported;

  /// No description provided for @endpointMediaReadinessUnreachable.
  ///
  /// In en, this message translates to:
  /// **'Could not read public media. Check the address, network or CORS settings.'**
  String get endpointMediaReadinessUnreachable;

  /// No description provided for @endpointReset.
  ///
  /// In en, this message translates to:
  /// **'Reset to default'**
  String get endpointReset;

  /// No description provided for @endpointHint.
  ///
  /// In en, this message translates to:
  /// **'Switching rebuilds the network layer immediately. If the new endpoint points at a different backend, you may need to sign in again. All URLs are sourced from assets/config/app_config.json + SharedPreferences — none are hardcoded in source.'**
  String get endpointHint;

  /// No description provided for @b13MediaModeS3.
  ///
  /// In en, this message translates to:
  /// **'S3 Direct'**
  String get b13MediaModeS3;

  /// No description provided for @b13MediaModeLocal.
  ///
  /// In en, this message translates to:
  /// **'Local Upload'**
  String get b13MediaModeLocal;

  /// No description provided for @b13MediaStageHashing.
  ///
  /// In en, this message translates to:
  /// **'Computing SHA-256…'**
  String get b13MediaStageHashing;

  /// No description provided for @b13MediaStageInitializing.
  ///
  /// In en, this message translates to:
  /// **'Requesting multipart plan…'**
  String get b13MediaStageInitializing;

  /// No description provided for @b13MediaStageUploadingLocal.
  ///
  /// In en, this message translates to:
  /// **'Uploading directly…'**
  String get b13MediaStageUploadingLocal;

  /// No description provided for @b13MediaStageUploadingParts.
  ///
  /// In en, this message translates to:
  /// **'Uploading part {current} / {total}…'**
  String b13MediaStageUploadingParts({
    required String current,
    required String total,
  });

  /// No description provided for @b13MediaStageCompleting.
  ///
  /// In en, this message translates to:
  /// **'Verifying and generating previews…'**
  String get b13MediaStageCompleting;

  /// No description provided for @b13MediaStageCompleted.
  ///
  /// In en, this message translates to:
  /// **'Upload complete'**
  String get b13MediaStageCompleted;

  /// No description provided for @b13MediaStageFailed.
  ///
  /// In en, this message translates to:
  /// **'Upload interrupted'**
  String get b13MediaStageFailed;

  /// No description provided for @b13MediaStageCancelled.
  ///
  /// In en, this message translates to:
  /// **'Upload cancelled'**
  String get b13MediaStageCancelled;

  /// No description provided for @b13MediaCancelUpload.
  ///
  /// In en, this message translates to:
  /// **'Cancel upload'**
  String get b13MediaCancelUpload;

  /// No description provided for @b13MediaRetryUpload.
  ///
  /// In en, this message translates to:
  /// **'Retry upload'**
  String get b13MediaRetryUpload;

  /// No description provided for @b13MediaSheetTitle.
  ///
  /// In en, this message translates to:
  /// **'Multipart Media Upload'**
  String get b13MediaSheetTitle;

  /// No description provided for @b31CommonUnavailable.
  ///
  /// In en, this message translates to:
  /// **'This B3.1 capability is not enabled on this server yet.'**
  String get b31CommonUnavailable;

  /// No description provided for @b31SectionTitle.
  ///
  /// In en, this message translates to:
  /// **'B3.1 Push, Lists & Exports'**
  String get b31SectionTitle;

  /// No description provided for @b31PushTitle.
  ///
  /// In en, this message translates to:
  /// **'Web Push & Preferences'**
  String get b31PushTitle;

  /// No description provided for @b31PushChannelPush.
  ///
  /// In en, this message translates to:
  /// **'Real-time community alerts'**
  String get b31PushChannelPush;

  /// No description provided for @b31PushCategories.
  ///
  /// In en, this message translates to:
  /// **'Alert categories'**
  String get b31PushCategories;

  /// No description provided for @b31PushScope.
  ///
  /// In en, this message translates to:
  /// **'Muting keeps inbox items and messages. Login alerts follow security settings. Equal times mute all day.'**
  String get b31PushScope;

  /// No description provided for @b31PushMentions.
  ///
  /// In en, this message translates to:
  /// **'Mentions'**
  String get b31PushMentions;

  /// No description provided for @b31PushReplies.
  ///
  /// In en, this message translates to:
  /// **'Comments and replies'**
  String get b31PushReplies;

  /// No description provided for @b31PushLikes.
  ///
  /// In en, this message translates to:
  /// **'Likes'**
  String get b31PushLikes;

  /// No description provided for @b31PushFollows.
  ///
  /// In en, this message translates to:
  /// **'New followers'**
  String get b31PushFollows;

  /// No description provided for @b31PushDirectMessages.
  ///
  /// In en, this message translates to:
  /// **'Direct messages'**
  String get b31PushDirectMessages;

  /// No description provided for @b31PushGroupEvents.
  ///
  /// In en, this message translates to:
  /// **'Group activity'**
  String get b31PushGroupEvents;

  /// No description provided for @b31PushQuietHours.
  ///
  /// In en, this message translates to:
  /// **'Quiet hours'**
  String get b31PushQuietHours;

  /// No description provided for @b31PushQuietStart.
  ///
  /// In en, this message translates to:
  /// **'Start (HH:MM)'**
  String get b31PushQuietStart;

  /// No description provided for @b31PushQuietEnd.
  ///
  /// In en, this message translates to:
  /// **'End (HH:MM)'**
  String get b31PushQuietEnd;

  /// No description provided for @b31PushTimezone.
  ///
  /// In en, this message translates to:
  /// **'IANA timezone'**
  String get b31PushTimezone;

  /// No description provided for @b31PushSubscriptions.
  ///
  /// In en, this message translates to:
  /// **'Registered devices and browsers'**
  String get b31PushSubscriptions;

  /// No description provided for @b31PushBrowserHint.
  ///
  /// In en, this message translates to:
  /// **'Add browsers on the web. Removing a registration leaves system and browser permissions unchanged.'**
  String get b31PushBrowserHint;

  /// No description provided for @b31PushNativeRegistering.
  ///
  /// In en, this message translates to:
  /// **'Enabling push notifications on this device…'**
  String get b31PushNativeRegistering;

  /// No description provided for @b31PushNativeRegistered.
  ///
  /// In en, this message translates to:
  /// **'Push notifications are enabled on this device.'**
  String get b31PushNativeRegistered;

  /// No description provided for @b31PushNativeDenied.
  ///
  /// In en, this message translates to:
  /// **'Notifications are blocked. Allow them in system settings, then turn alerts back on.'**
  String get b31PushNativeDenied;

  /// No description provided for @b31PushNativeUnsupported.
  ///
  /// In en, this message translates to:
  /// **'This device does not support native push. You can still check your inbox.'**
  String get b31PushNativeUnsupported;

  /// No description provided for @b31PushNativeFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not register this device for push. Try again later.'**
  String get b31PushNativeFailed;

  /// No description provided for @b31PushNativeFcm.
  ///
  /// In en, this message translates to:
  /// **'Android device'**
  String get b31PushNativeFcm;

  /// No description provided for @b31PushNativeApns.
  ///
  /// In en, this message translates to:
  /// **'Apple device'**
  String get b31PushNativeApns;

  /// No description provided for @b31PushRemove.
  ///
  /// In en, this message translates to:
  /// **'Remove from this account'**
  String get b31PushRemove;

  /// No description provided for @b31PushUnknownProvider.
  ///
  /// In en, this message translates to:
  /// **'Unknown push service'**
  String get b31PushUnknownProvider;

  /// No description provided for @b31PushSessionChanged.
  ///
  /// In en, this message translates to:
  /// **'Account changed. Reopen settings.'**
  String get b31PushSessionChanged;

  /// No description provided for @b31PushLoadFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to load push preferences.'**
  String get b31PushLoadFailed;

  /// No description provided for @b31PushSaveFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to save changes.'**
  String get b31PushSaveFailed;

  /// No description provided for @b31PushDeleteFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to delete subscription.'**
  String get b31PushDeleteFailed;

  /// No description provided for @b31ListsTitle.
  ///
  /// In en, this message translates to:
  /// **'Custom User Lists'**
  String get b31ListsTitle;

  /// No description provided for @b31ListsNameLabel.
  ///
  /// In en, this message translates to:
  /// **'List name'**
  String get b31ListsNameLabel;

  /// No description provided for @b31ListsPrivate.
  ///
  /// In en, this message translates to:
  /// **'Private'**
  String get b31ListsPrivate;

  /// No description provided for @b31ListsPublic.
  ///
  /// In en, this message translates to:
  /// **'Public'**
  String get b31ListsPublic;

  /// No description provided for @b31ListsCreate.
  ///
  /// In en, this message translates to:
  /// **'Create list'**
  String get b31ListsCreate;

  /// No description provided for @b31ListsSearchHint.
  ///
  /// In en, this message translates to:
  /// **'Search by name or username'**
  String get b31ListsSearchHint;

  /// No description provided for @b31ListsNoResults.
  ///
  /// In en, this message translates to:
  /// **'No matching users.'**
  String get b31ListsNoResults;

  /// No description provided for @b31ListsSearchFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not search users. Try again.'**
  String get b31ListsSearchFailed;

  /// No description provided for @b31ListsRemoveMember.
  ///
  /// In en, this message translates to:
  /// **'Remove member'**
  String get b31ListsRemoveMember;

  /// No description provided for @b31ListsEmptyTimeline.
  ///
  /// In en, this message translates to:
  /// **'No visible posts in this list.'**
  String get b31ListsEmptyTimeline;

  /// No description provided for @b31ListsOpenPost.
  ///
  /// In en, this message translates to:
  /// **'View post'**
  String get b31ListsOpenPost;

  /// No description provided for @b31ListsAddMember.
  ///
  /// In en, this message translates to:
  /// **'Add member'**
  String get b31ListsAddMember;

  /// No description provided for @b31ListsLoadFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to load lists.'**
  String get b31ListsLoadFailed;

  /// No description provided for @b31ListsSaveFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to update list.'**
  String get b31ListsSaveFailed;

  /// No description provided for @b31ThreadComposeAction.
  ///
  /// In en, this message translates to:
  /// **'Compose post thread'**
  String get b31ThreadComposeAction;

  /// No description provided for @b31ThreadComposeTitle.
  ///
  /// In en, this message translates to:
  /// **'Create Post Thread'**
  String get b31ThreadComposeTitle;

  /// No description provided for @b31ThreadViewAction.
  ///
  /// In en, this message translates to:
  /// **'View thread'**
  String get b31ThreadViewAction;

  /// No description provided for @b31ThreadViewTitle.
  ///
  /// In en, this message translates to:
  /// **'Post Thread'**
  String get b31ThreadViewTitle;

  /// No description provided for @b31ThreadFollowers.
  ///
  /// In en, this message translates to:
  /// **'Followers'**
  String get b31ThreadFollowers;

  /// No description provided for @b31ThreadPublish.
  ///
  /// In en, this message translates to:
  /// **'Publish thread'**
  String get b31ThreadPublish;

  /// No description provided for @b31ThreadCreated.
  ///
  /// In en, this message translates to:
  /// **'Post thread published'**
  String get b31ThreadCreated;

  /// No description provided for @b31ThreadCreateFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to publish thread.'**
  String get b31ThreadCreateFailed;

  /// No description provided for @b31ThreadLoadFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to load thread.'**
  String get b31ThreadLoadFailed;

  /// No description provided for @b31ExportsTitle.
  ///
  /// In en, this message translates to:
  /// **'Async Account Exports'**
  String get b31ExportsTitle;

  /// No description provided for @b31ExportsStart.
  ///
  /// In en, this message translates to:
  /// **'Start export'**
  String get b31ExportsStart;

  /// No description provided for @b31ExportsRecover.
  ///
  /// In en, this message translates to:
  /// **'Find latest export'**
  String get b31ExportsRecover;

  /// No description provided for @b31ExportsNone.
  ///
  /// In en, this message translates to:
  /// **'No recent export is available.'**
  String get b31ExportsNone;

  /// No description provided for @b31ExportsStatusPending.
  ///
  /// In en, this message translates to:
  /// **'Queued'**
  String get b31ExportsStatusPending;

  /// No description provided for @b31ExportsStatusRunning.
  ///
  /// In en, this message translates to:
  /// **'Generating'**
  String get b31ExportsStatusRunning;

  /// No description provided for @b31ExportsStatusReady.
  ///
  /// In en, this message translates to:
  /// **'Ready'**
  String get b31ExportsStatusReady;

  /// No description provided for @b31ExportsStatusExpired.
  ///
  /// In en, this message translates to:
  /// **'Expired'**
  String get b31ExportsStatusExpired;

  /// No description provided for @b31ExportsStatusFailed.
  ///
  /// In en, this message translates to:
  /// **'Export failed'**
  String get b31ExportsStatusFailed;

  /// No description provided for @b31ExportsAgain.
  ///
  /// In en, this message translates to:
  /// **'Export again'**
  String get b31ExportsAgain;

  /// No description provided for @b31ExportsFailedAt.
  ///
  /// In en, this message translates to:
  /// **'Failed at'**
  String get b31ExportsFailedAt;

  /// No description provided for @b31ExportsFailure.
  ///
  /// In en, this message translates to:
  /// **'We couldn\'t create your archive. You can start a new export now.'**
  String get b31ExportsFailure;

  /// No description provided for @b31ExportsDownload.
  ///
  /// In en, this message translates to:
  /// **'Download archive'**
  String get b31ExportsDownload;

  /// No description provided for @b31ExportsConflict.
  ///
  /// In en, this message translates to:
  /// **'An active export job is already running (409).'**
  String get b31ExportsConflict;

  /// No description provided for @b31ExportsNotReady.
  ///
  /// In en, this message translates to:
  /// **'Export archive is not ready yet.'**
  String get b31ExportsNotReady;

  /// No description provided for @b31ExportsExpired.
  ///
  /// In en, this message translates to:
  /// **'Export download expired after 24h (410).'**
  String get b31ExportsExpired;

  /// No description provided for @b31ExportsCreateFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to create export job.'**
  String get b31ExportsCreateFailed;

  /// No description provided for @b31ExportsDownloadFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to download export archive.'**
  String get b31ExportsDownloadFailed;

  /// No description provided for @b31ExportsRefreshFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not refresh export status. Try again.'**
  String get b31ExportsRefreshFailed;

  /// No description provided for @b31ExportsSaveFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not save the file. Check the location and free space.'**
  String get b31ExportsSaveFailed;

  /// No description provided for @b31ExportsSaved.
  ///
  /// In en, this message translates to:
  /// **'Export file saved.'**
  String get b31ExportsSaved;

  /// No description provided for @b31ExportsRequested.
  ///
  /// In en, this message translates to:
  /// **'Download requested. Check your browser for progress.'**
  String get b31ExportsRequested;

  /// No description provided for @b31ExportsCancelled.
  ///
  /// In en, this message translates to:
  /// **'Save cancelled.'**
  String get b31ExportsCancelled;

  /// No description provided for @b21CollectionsTitle.
  ///
  /// In en, this message translates to:
  /// **'Bookmark Collections'**
  String get b21CollectionsTitle;

  /// No description provided for @b21CollectionsAll.
  ///
  /// In en, this message translates to:
  /// **'All Bookmarks'**
  String get b21CollectionsAll;

  /// No description provided for @b21CollectionsUnassigned.
  ///
  /// In en, this message translates to:
  /// **'Unassigned'**
  String get b21CollectionsUnassigned;

  /// No description provided for @b21CollectionsCreate.
  ///
  /// In en, this message translates to:
  /// **'New'**
  String get b21CollectionsCreate;

  /// No description provided for @b21CollectionsRefresh.
  ///
  /// In en, this message translates to:
  /// **'Refresh collections'**
  String get b21CollectionsRefresh;

  /// No description provided for @b21CollectionsCreateTitle.
  ///
  /// In en, this message translates to:
  /// **'Create Collection'**
  String get b21CollectionsCreateTitle;

  /// No description provided for @b21CollectionsEditTitle.
  ///
  /// In en, this message translates to:
  /// **'Edit Collection'**
  String get b21CollectionsEditTitle;

  /// No description provided for @b21CollectionsNameLabel.
  ///
  /// In en, this message translates to:
  /// **'Name'**
  String get b21CollectionsNameLabel;

  /// No description provided for @b21CollectionsDescriptionLabel.
  ///
  /// In en, this message translates to:
  /// **'Description (optional)'**
  String get b21CollectionsDescriptionLabel;

  /// No description provided for @b21CollectionsDeleteTitle.
  ///
  /// In en, this message translates to:
  /// **'Delete collection?'**
  String get b21CollectionsDeleteTitle;

  /// No description provided for @b21CollectionsDeleteDescription.
  ///
  /// In en, this message translates to:
  /// **'Removes this grouping only; posts remain bookmarked.'**
  String get b21CollectionsDeleteDescription;

  /// No description provided for @b21CollectionsDeleted.
  ///
  /// In en, this message translates to:
  /// **'Collection deleted'**
  String get b21CollectionsDeleted;

  /// No description provided for @b21CollectionsConflict.
  ///
  /// In en, this message translates to:
  /// **'Duplicate collection name or maximum of 50 collections reached.'**
  String get b21CollectionsConflict;

  /// No description provided for @b21CollectionsUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Bookmark collections service is unavailable.'**
  String get b21CollectionsUnavailable;

  /// No description provided for @b21CollectionsPickerButton.
  ///
  /// In en, this message translates to:
  /// **'Collections'**
  String get b21CollectionsPickerButton;

  /// No description provided for @b21CollectionsPickerTitle.
  ///
  /// In en, this message translates to:
  /// **'Manage Collections'**
  String get b21CollectionsPickerTitle;

  /// No description provided for @b21CollectionsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No collections yet. Create one above.'**
  String get b21CollectionsEmpty;

  /// No description provided for @b21CollectionsValidationNameRequired.
  ///
  /// In en, this message translates to:
  /// **'Collection name is required.'**
  String get b21CollectionsValidationNameRequired;

  /// No description provided for @b21CollectionsValidationNameTooLong.
  ///
  /// In en, this message translates to:
  /// **'Collection name must be at most 40 characters.'**
  String get b21CollectionsValidationNameTooLong;

  /// No description provided for @b21CollectionsValidationDescriptionTooLong.
  ///
  /// In en, this message translates to:
  /// **'Description must be at most 160 characters.'**
  String get b21CollectionsValidationDescriptionTooLong;

  /// No description provided for @b21CollectionsValidationControlChars.
  ///
  /// In en, this message translates to:
  /// **'Control characters are not allowed.'**
  String get b21CollectionsValidationControlChars;

  /// No description provided for @b21CollectionsValidationInvalid.
  ///
  /// In en, this message translates to:
  /// **'Please check collection input.'**
  String get b21CollectionsValidationInvalid;

  /// No description provided for @b21RevisionsButton.
  ///
  /// In en, this message translates to:
  /// **'Edit History'**
  String get b21RevisionsButton;

  /// No description provided for @b21RevisionsTitle.
  ///
  /// In en, this message translates to:
  /// **'Post Edit History'**
  String get b21RevisionsTitle;

  /// No description provided for @b21RevisionsDescription.
  ///
  /// In en, this message translates to:
  /// **'View archived versions retained for the past 90 days.'**
  String get b21RevisionsDescription;

  /// No description provided for @b21RevisionsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No archived edit revisions yet.'**
  String get b21RevisionsEmpty;

  /// No description provided for @b21RevisionsNotFound.
  ///
  /// In en, this message translates to:
  /// **'This post is unavailable or cannot be viewed.'**
  String get b21RevisionsNotFound;

  /// No description provided for @b21RevisionsUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Edit history service is unavailable.'**
  String get b21RevisionsUnavailable;

  /// No description provided for @b21RevisionsLoadOlder.
  ///
  /// In en, this message translates to:
  /// **'Load older revisions'**
  String get b21RevisionsLoadOlder;

  /// No description provided for @b21RevisionsNoText.
  ///
  /// In en, this message translates to:
  /// **'(No plain text content)'**
  String get b21RevisionsNoText;

  /// No description provided for @b22CommonUnavailable.
  ///
  /// In en, this message translates to:
  /// **'This chat discovery feature is not enabled on this server yet.'**
  String get b22CommonUnavailable;

  /// No description provided for @b22CommonLoadMore.
  ///
  /// In en, this message translates to:
  /// **'Load more'**
  String get b22CommonLoadMore;

  /// No description provided for @b22SearchOpenAction.
  ///
  /// In en, this message translates to:
  /// **'Global message search'**
  String get b22SearchOpenAction;

  /// No description provided for @b22SearchTitle.
  ///
  /// In en, this message translates to:
  /// **'Global Message Search'**
  String get b22SearchTitle;

  /// No description provided for @b22SearchPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Search messages...'**
  String get b22SearchPlaceholder;

  /// No description provided for @b22SearchSubmit.
  ///
  /// In en, this message translates to:
  /// **'Search'**
  String get b22SearchSubmit;

  /// No description provided for @b22SearchInitialHint.
  ///
  /// In en, this message translates to:
  /// **'Enter a keyword to search across channel and direct messages.'**
  String get b22SearchInitialHint;

  /// No description provided for @b22SearchEmpty.
  ///
  /// In en, this message translates to:
  /// **'No matching chat messages found.'**
  String get b22SearchEmpty;

  /// No description provided for @b22SearchNonTextHit.
  ///
  /// In en, this message translates to:
  /// **'[Non-text message]'**
  String get b22SearchNonTextHit;

  /// No description provided for @b22SearchValidationEmpty.
  ///
  /// In en, this message translates to:
  /// **'Please enter a search keyword.'**
  String get b22SearchValidationEmpty;

  /// No description provided for @b22SearchValidationTooLong.
  ///
  /// In en, this message translates to:
  /// **'Search keyword cannot exceed 400 UTF-8 bytes.'**
  String get b22SearchValidationTooLong;

  /// No description provided for @b22SearchLoadFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to search messages.'**
  String get b22SearchLoadFailed;

  /// No description provided for @b22SearchJumpNotice.
  ///
  /// In en, this message translates to:
  /// **'Load this conversation in the list first.'**
  String get b22SearchJumpNotice;

  /// No description provided for @b22SearchScopeAll.
  ///
  /// In en, this message translates to:
  /// **'All'**
  String get b22SearchScopeAll;

  /// No description provided for @b22SearchScopeChannel.
  ///
  /// In en, this message translates to:
  /// **'Channels'**
  String get b22SearchScopeChannel;

  /// No description provided for @b22SearchScopeDirect.
  ///
  /// In en, this message translates to:
  /// **'Direct'**
  String get b22SearchScopeDirect;

  /// No description provided for @b22ThreadOpenAction.
  ///
  /// In en, this message translates to:
  /// **'Open thread'**
  String get b22ThreadOpenAction;

  /// No description provided for @b22ThreadTitle.
  ///
  /// In en, this message translates to:
  /// **'Message Thread'**
  String get b22ThreadTitle;

  /// No description provided for @b22ThreadEmptyReplies.
  ///
  /// In en, this message translates to:
  /// **'No replies in this thread yet.'**
  String get b22ThreadEmptyReplies;

  /// No description provided for @b22ThreadReplyPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Reply in thread...'**
  String get b22ThreadReplyPlaceholder;

  /// No description provided for @b22ThreadSendReply.
  ///
  /// In en, this message translates to:
  /// **'Send reply'**
  String get b22ThreadSendReply;

  /// No description provided for @b22ThreadLoadFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to load thread.'**
  String get b22ThreadLoadFailed;

  /// No description provided for @b22ThreadReplyFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to send thread reply.'**
  String get b22ThreadReplyFailed;

  /// No description provided for @b22CallHistoryOpenAction.
  ///
  /// In en, this message translates to:
  /// **'Call history'**
  String get b22CallHistoryOpenAction;

  /// No description provided for @b22CallHistoryTitle.
  ///
  /// In en, this message translates to:
  /// **'My Call History'**
  String get b22CallHistoryTitle;

  /// No description provided for @b22CallHistoryEmpty.
  ///
  /// In en, this message translates to:
  /// **'No call history yet.'**
  String get b22CallHistoryEmpty;

  /// No description provided for @b22CallHistoryLoadFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to load call history.'**
  String get b22CallHistoryLoadFailed;

  /// No description provided for @b22CallHistoryDirectionIncoming.
  ///
  /// In en, this message translates to:
  /// **'Incoming'**
  String get b22CallHistoryDirectionIncoming;

  /// No description provided for @b22CallHistoryDirectionOutgoing.
  ///
  /// In en, this message translates to:
  /// **'Outgoing'**
  String get b22CallHistoryDirectionOutgoing;

  /// No description provided for @b22CallHistoryModeVoice.
  ///
  /// In en, this message translates to:
  /// **'Voice'**
  String get b22CallHistoryModeVoice;

  /// No description provided for @b22CallHistoryModeVideo.
  ///
  /// In en, this message translates to:
  /// **'Video'**
  String get b22CallHistoryModeVideo;

  /// No description provided for @b22CallHistoryOutcomeCompleted.
  ///
  /// In en, this message translates to:
  /// **'Completed'**
  String get b22CallHistoryOutcomeCompleted;

  /// No description provided for @b22CallHistoryOutcomeDeclined.
  ///
  /// In en, this message translates to:
  /// **'Declined'**
  String get b22CallHistoryOutcomeDeclined;

  /// No description provided for @b22CallHistoryOutcomeCanceled.
  ///
  /// In en, this message translates to:
  /// **'Canceled'**
  String get b22CallHistoryOutcomeCanceled;

  /// No description provided for @b22CallHistoryOutcomeMissed.
  ///
  /// In en, this message translates to:
  /// **'Missed'**
  String get b22CallHistoryOutcomeMissed;

  /// No description provided for @b22CallHistoryOutcomeDisconnected.
  ///
  /// In en, this message translates to:
  /// **'Disconnected'**
  String get b22CallHistoryOutcomeDisconnected;

  /// No description provided for @b23CommonUnavailable.
  ///
  /// In en, this message translates to:
  /// **'This AI reading feature is not enabled on this server yet.'**
  String get b23CommonUnavailable;

  /// No description provided for @b23TranslateButton.
  ///
  /// In en, this message translates to:
  /// **'Translate'**
  String get b23TranslateButton;

  /// No description provided for @b23TranslateTitle.
  ///
  /// In en, this message translates to:
  /// **'AI Translation'**
  String get b23TranslateTitle;

  /// No description provided for @b23TranslateTargetLabel.
  ///
  /// In en, this message translates to:
  /// **'Target language'**
  String get b23TranslateTargetLabel;

  /// No description provided for @b23TranslateRun.
  ///
  /// In en, this message translates to:
  /// **'Translate'**
  String get b23TranslateRun;

  /// No description provided for @b23TranslateFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to translate text.'**
  String get b23TranslateFailed;

  /// No description provided for @b23PostSummaryButton.
  ///
  /// In en, this message translates to:
  /// **'AI Summary'**
  String get b23PostSummaryButton;

  /// No description provided for @b23PostSummaryTitle.
  ///
  /// In en, this message translates to:
  /// **'AI Reading Summary'**
  String get b23PostSummaryTitle;

  /// No description provided for @b23PostSummaryIncludeComments.
  ///
  /// In en, this message translates to:
  /// **'Include comments in summary'**
  String get b23PostSummaryIncludeComments;

  /// No description provided for @b23PostSummaryEmpty.
  ///
  /// In en, this message translates to:
  /// **'No summarizable content found.'**
  String get b23PostSummaryEmpty;

  /// No description provided for @b23PostSummaryFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to summarize post.'**
  String get b23PostSummaryFailed;

  /// No description provided for @b23ChannelDigestButton.
  ///
  /// In en, this message translates to:
  /// **'Channel digest'**
  String get b23ChannelDigestButton;

  /// No description provided for @b23ChannelDigestTitle.
  ///
  /// In en, this message translates to:
  /// **'Channel Message Digest'**
  String get b23ChannelDigestTitle;

  /// No description provided for @b23ChannelDigestEmpty.
  ///
  /// In en, this message translates to:
  /// **'No summarizable messages in this window.'**
  String get b23ChannelDigestEmpty;

  /// No description provided for @b23ChannelDigestFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to generate channel digest.'**
  String get b23ChannelDigestFailed;

  /// No description provided for @b23KnowledgeOpenAction.
  ///
  /// In en, this message translates to:
  /// **'Knowledge docs'**
  String get b23KnowledgeOpenAction;

  /// No description provided for @b23KnowledgeTitle.
  ///
  /// In en, this message translates to:
  /// **'Group Knowledge Docs'**
  String get b23KnowledgeTitle;

  /// No description provided for @b23KnowledgeNewDoc.
  ///
  /// In en, this message translates to:
  /// **'New'**
  String get b23KnowledgeNewDoc;

  /// No description provided for @b23KnowledgeEmpty.
  ///
  /// In en, this message translates to:
  /// **'No group knowledge docs yet.'**
  String get b23KnowledgeEmpty;

  /// No description provided for @b23KnowledgeLoadMore.
  ///
  /// In en, this message translates to:
  /// **'Load more'**
  String get b23KnowledgeLoadMore;

  /// No description provided for @b23KnowledgeLoadFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to load knowledge docs.'**
  String get b23KnowledgeLoadFailed;

  /// No description provided for @b23KnowledgeSaveFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to save knowledge doc.'**
  String get b23KnowledgeSaveFailed;

  /// No description provided for @b23KnowledgeDeleteFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to delete knowledge doc.'**
  String get b23KnowledgeDeleteFailed;

  /// No description provided for @b23KnowledgeConflict.
  ///
  /// In en, this message translates to:
  /// **'Revision conflict (409). Reload latest before saving.'**
  String get b23KnowledgeConflict;

  /// No description provided for @b23KnowledgeReload.
  ///
  /// In en, this message translates to:
  /// **'Reload'**
  String get b23KnowledgeReload;

  /// No description provided for @b23KnowledgeTitleLabel.
  ///
  /// In en, this message translates to:
  /// **'Title'**
  String get b23KnowledgeTitleLabel;

  /// No description provided for @b23KnowledgeContentLabel.
  ///
  /// In en, this message translates to:
  /// **'Content'**
  String get b23KnowledgeContentLabel;

  /// No description provided for @discoverRecommendedGroups.
  ///
  /// In en, this message translates to:
  /// **'Recommended groups'**
  String get discoverRecommendedGroups;

  /// No description provided for @commandPaletteHint.
  ///
  /// In en, this message translates to:
  /// **'Search or jump to a page'**
  String get commandPaletteHint;

  /// No description provided for @billingSandboxTitle.
  ///
  /// In en, this message translates to:
  /// **'Subscription sandbox'**
  String get billingSandboxTitle;

  /// No description provided for @billingSandboxNotice.
  ///
  /// In en, this message translates to:
  /// **'Simulation only. No charges or changes to live usage.'**
  String get billingSandboxNotice;

  /// No description provided for @billingSandboxComparison.
  ///
  /// In en, this message translates to:
  /// **'Request limits per {seconds} seconds'**
  String billingSandboxComparison({required String seconds});

  /// No description provided for @billingSandboxCycle.
  ///
  /// In en, this message translates to:
  /// **'{days}-day cycle'**
  String billingSandboxCycle({required String days});

  /// No description provided for @billingSandboxInvoices.
  ///
  /// In en, this message translates to:
  /// **'Simulated invoices'**
  String get billingSandboxInvoices;

  /// No description provided for @billingSandboxEmpty.
  ///
  /// In en, this message translates to:
  /// **'No invoices'**
  String get billingSandboxEmpty;

  /// No description provided for @billingSandboxCancel.
  ///
  /// In en, this message translates to:
  /// **'Cancel auto-renewal'**
  String get billingSandboxCancel;

  /// No description provided for @billingSandboxRefresh.
  ///
  /// In en, this message translates to:
  /// **'Refresh subscription'**
  String get billingSandboxRefresh;

  /// No description provided for @billingSandboxNone.
  ///
  /// In en, this message translates to:
  /// **'No subscription'**
  String get billingSandboxNone;

  /// No description provided for @billingSandboxActive.
  ///
  /// In en, this message translates to:
  /// **'Active'**
  String get billingSandboxActive;

  /// No description provided for @billingSandboxPendingPayment.
  ///
  /// In en, this message translates to:
  /// **'Pending simulated payment'**
  String get billingSandboxPendingPayment;

  /// No description provided for @billingSandboxPastDue.
  ///
  /// In en, this message translates to:
  /// **'Past due'**
  String get billingSandboxPastDue;

  /// No description provided for @billingSandboxCancelAtPeriodEnd.
  ///
  /// In en, this message translates to:
  /// **'Auto-renewal off until expiry'**
  String get billingSandboxCancelAtPeriodEnd;

  /// No description provided for @billingSandboxCanceled.
  ///
  /// In en, this message translates to:
  /// **'Canceled'**
  String get billingSandboxCanceled;

  /// No description provided for @billingSandboxExpired.
  ///
  /// In en, this message translates to:
  /// **'Expired'**
  String get billingSandboxExpired;

  /// No description provided for @socialVnext2ProfileCover.
  ///
  /// In en, this message translates to:
  /// **'Profile cover'**
  String get socialVnext2ProfileCover;

  /// No description provided for @socialVnext2Status.
  ///
  /// In en, this message translates to:
  /// **'User status'**
  String get socialVnext2Status;

  /// No description provided for @socialVnext2AddReaction.
  ///
  /// In en, this message translates to:
  /// **'Add reaction'**
  String get socialVnext2AddReaction;

  /// No description provided for @socialVnext2UndoReaction.
  ///
  /// In en, this message translates to:
  /// **'Remove reaction'**
  String get socialVnext2UndoReaction;
}

class _ArbLocalizationsDelegate
    extends LocalizationsDelegate<ArbLocalizations> {
  const _ArbLocalizationsDelegate();

  @override
  Future<ArbLocalizations> load(Locale locale) {
    return SynchronousFuture<ArbLocalizations>(lookupArbLocalizations(locale));
  }

  @override
  bool isSupported(Locale locale) =>
      <String>['en', 'zh'].contains(locale.languageCode);

  @override
  bool shouldReload(_ArbLocalizationsDelegate old) => false;
}

ArbLocalizations lookupArbLocalizations(Locale locale) {
  // Lookup logic when only language code is specified.
  switch (locale.languageCode) {
    case 'en':
      return ArbLocalizationsEn();
    case 'zh':
      return ArbLocalizationsZh();
  }

  throw FlutterError(
    'ArbLocalizations.delegate failed to load unsupported locale "$locale". This is likely '
    'an issue with the localizations generation tool. Please file an issue '
    'on GitHub with a reproducible sample app and the gen-l10n configuration '
    'that was used.',
  );
}
