import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import { transformSync } from 'esbuild';
import { useCopyFeedback } from '../app/composables/useCopyFeedback.ts';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('useCopyFeedback marks copied keys, resets on timeout, and interrupts cleanly on rapid clicks', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const feedback = useCopyFeedback(1200);
  assert.equal(feedback.isCopied('secret'), false);

  feedback.markCopied('secret');
  assert.equal(feedback.isCopied('secret'), true);
  t.mock.timers.tick(900);
  assert.equal(feedback.isCopied('secret'), true);

  // Interrupt before expiry: timer must extend from the latest click.
  feedback.markCopied('secret');
  t.mock.timers.tick(400);
  assert.equal(feedback.isCopied('secret'), true);

  feedback.markCopied('invite:7');
  assert.equal(feedback.isCopied('secret'), false);
  assert.equal(feedback.isCopied('invite:7'), true);

  t.mock.timers.tick(1200);
  assert.equal(feedback.isCopied('invite:7'), false);
});

test('useCopyFeedback.copyText avoids marking copied when clipboard write fails and reset clears immediately', async () => {
  const feedback = useCopyFeedback(1500);
  const failed = await feedback.copyText('a', 'hello', async () => {
    throw new Error('denied');
  });
  assert.equal(failed, false);
  assert.equal(feedback.isCopied('a'), false);

  const writes = [];
  const ok = await feedback.copyText('a', 'hello', async value => {
    writes.push(value);
  });
  assert.equal(ok, true);
  assert.deepEqual(writes, ['hello']);
  assert.equal(feedback.isCopied('a'), true);

  feedback.reset();
  assert.equal(feedback.isCopied('a'), false);
});

test('content-motion and glass-overlays enforce critically damped easing, blur-fade counters, 0-CLS stacks, and HUD fallbacks', () => {
  const motionCss = read('app/assets/css/content-motion.css');
  const overlayCss = read('app/assets/css/glass-overlays.css');

  assert.match(motionCss, /--ease-tactile:\s*cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/);
  assert.match(motionCss, /\.stateful-btn-stack\s*\{\s*display:\s*grid;/);
  assert.match(motionCss, /\.stateful-btn-layer\s*\{[\s\S]*grid-area:\s*1\s*\/\s*1/);
  assert.match(motionCss, /@keyframes w3-roll-in[\s\S]*blur\(2px\)/);
  assert.match(motionCss, /@keyframes otp-error-shake[\s\S]*translate3d\(-5px,\s*0,\s*0\)/);
  assert.match(motionCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.otp-shake-active\s*\{\s*animation:\s*none;/);

  assert.match(overlayCss, /\.floating-context-hud\s*\{[\s\S]*border-radius:\s*9999px[\s\S]*backdrop-filter:[\s\S]*font-variant-numeric:\s*tabular-nums/);
  assert.match(overlayCss, /\.hud-pill-enter-active[\s\S]*\.hud-pill-enter-from/);
  assert.match(overlayCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.hud-pill-enter-active,\s*\.hud-pill-leave-active\s*\{\s*transition:\s*none;/);
  assert.match(overlayCss, /@media \(prefers-reduced-transparency: reduce\)[\s\S]*\.floating-context-hud\s*\{[\s\S]*backdrop-filter:\s*none;/);
  assert.doesNotMatch(overlayCss, /\.bento-card/);
});

test('AppButton compiles and locks geometry across idle, loading, and success states', () => {
  const src = read('app/components/app/AppButton.vue');
  const { descriptor } = parse(src);
  const compiled = compileScript(descriptor, { id: 'app-button', inlineTemplate: true });
  assert.doesNotThrow(() => transformSync(compiled.content, { loader: 'ts', format: 'esm' }));
  assert.match(src, /stateful-btn-stack/);
  assert.match(src, /state\?:\s*'idle'\s*\|\s*'loading'\s*\|\s*'success'/);
  assert.match(src, /successLabel\?:\s*string/);
  assert.match(src, /text-emerald-500/);
});

test('PinInput group and slots propagate synchronized invalid state, rounded cells, and auth error hooks', () => {
  const indexTs = read('app/components/ui/pin-input/index.ts');
  const groupVue = read('app/components/ui/pin-input/PinInputGroup.vue');
  const slotVue = read('app/components/ui/pin-input/PinInputSlot.vue');

  assert.match(indexTs, /PIN_INPUT_INVALID_KEY/);
  assert.match(groupVue, /provide\(PIN_INPUT_INVALID_KEY/);
  assert.match(groupVue, /otp-shake-active/);
  assert.match(groupVue, /gap-2/);
  assert.match(slotVue, /inject\(PIN_INPUT_INVALID_KEY/);
  assert.match(slotVue, /rounded-md|rounded-\[10px\]/);
  assert.match(slotVue, /border-destructive/);
  assert.match(slotVue, /tabular-nums/);

  for (const path of [
    'app/pages/auth/sign-up.vue',
    'app/pages/auth/forgot-password.vue',
    'app/components/SecurityPageEmail.vue',
    'app/components/SecurityPagePasswordForm.vue'
  ]) {
    const vueSrc = read(path);
    assert.match(vueSrc, /<PinInputGroup\s+:invalid="Boolean\(otpError\)"\s+:shake-key="otpShakeKey">/, `${path}: missing synchronized PinInputGroup props`);
    assert.match(vueSrc, /@update:model-value="otpError = ''"/, `${path}: missing interruptible OTP error clear`);
    assert.match(vueSrc, /role="alert"[^>]*>\s*\{\{\s*otpError\s*\}\}/, `${path}: missing inline OTP alert`);
    assert.match(vueSrc, /isOtpRequestBusy/, `${path}: missing request-only spinner state`);
  }
});

test('Moderation HUD floats outside ModerationList and copy buttons provide interruptible checkmark feedback', () => {
  const modContent = read('app/pages/moderation/content.vue');
  const modList = read('app/components/ModerationList.vue');
  const unread = read('app/components/UnreadSummaryBadges.vue');

  assert.match(modContent, /<Transition name="hud-pill">/);
  assert.match(modContent, /class="floating-context-hud/);
  assert.match(modContent, /<AnimatedNumber :value="selectedIds\.size"/);
  assert.match(modList, /tabular-nums/);
  assert.match(unread, /<AnimatedNumber :value="view\.summary\[field\]"/);

  for (const path of [
    'app/components/SecurityPageTwoFactor.vue',
    'app/components/AiConversation.vue',
    'app/components/TweetCard.vue',
    'app/components/group-manage/GroupInvitesTab.vue'
  ]) {
    const src = path.endsWith('/GroupInvitesTab.vue')
      ? read(path) + read('app/components/group-manage/useGroupInvites.ts')
      : read(path);
    assert.match(src, /useCopyFeedback/, `${path}: missing useCopyFeedback`);
    assert.match(src, /stateful-btn-stack|success-label=/, `${path}: missing 0-CLS stateful stack`);
    assert.match(src, /text-emerald-500|success-label=/, `${path}: missing emerald confirmation feedback`);
  }
  assert.doesNotMatch(read('app/components/TweetCard.vue'), /liquid-glass-|backdrop-(?:blur|filter)|glass-float/);
});
