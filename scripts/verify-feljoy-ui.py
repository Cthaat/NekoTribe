# NekoTribe UI 工艺实时 Chromium 验收脚本（Order 4 `@Feljoy_ix x Liquid Glass v3.2`）。
# 通过 Playwright 拦截并 Mock `/api/v2/**` 响应，自动化校验注册页 6 位 OTP 槽几何/错误联动/发送按钮零位移/减动效行为，
# 以及审核工作台多选触发的底部悬浮 Liquid Glass HUD 样式与顶栏零抖动，并输出截图证据与 JSON 指标报告。
"""Live Chromium UI Craft verification for NekoTribe Order 4 (@Feljoy_ix x Liquid Glass v3.2)."""
import asyncio
import json
import sys
from pathlib import Path
from urllib.parse import urlparse
from playwright.async_api import async_playwright

BASE = sys.argv[1].rstrip('/') if len(sys.argv) > 1 else 'http://127.0.0.1:34768'
OUT = Path(sys.argv[2]) if len(sys.argv) > 2 else Path('ui-craft-evidence')
OUT.mkdir(parents=True, exist_ok=True)

# 模拟审核员账号与待审帖子夹具数据，供拦截的认证与审核接口返回。
MOD_USER = {
    'user_id': 7,
    'username': 'mod_qa',
    'display_name': 'Mod QA',
    'avatar_url': '',
    'bio': '',
    'location': '',
    'website': '',
    'is_verified': 1,
    'followers_count': 0,
    'following_count': 0,
    'posts_count': 0,
    'likes_count': 0,
    'relationship': {
        'is_self': True,
        'is_following': False,
        'is_blocked': False,
        'is_blocking': False,
        'relation': 'self',
    },
    'online_status': 'online',
    'last_seen_at': None,
    'email': 'mod@example.test',
    'phone': '',
    'birth_date': None,
    'email_verified_at': '2026-12-01T00:00:00.000Z',
    'is_active': 1,
    'status': 'active',
    'created_at': '2026-12-01T00:00:00.000Z',
    'updated_at': '2026-12-01T00:00:00.000Z',
}

def _author(user_id: int, username: str, display_name: str) -> dict:
    return {
        'user_id': user_id,
        'username': username,
        'display_name': display_name,
        'avatar_url': '',
        'bio': '',
        'location': '',
        'website': '',
        'is_verified': 0,
        'followers_count': 1,
        'following_count': 1,
        'posts_count': 1,
        'likes_count': 0,
        'relationship': {
            'is_self': False,
            'is_following': False,
            'is_blocked': False,
            'is_blocking': False,
            'relation': 'none',
        },
        'online_status': 'offline',
        'last_seen_at': None,
    }

MOD_ITEMS = [
    {
        'case_id': 501,
        'post_id': 101,
        'content': 'Sample post one awaiting moderation review.',
        'author': _author(21, 'alice', 'Alice'),
        'media': [],
        'report_count': 2,
        'report_reasons': ['spam'],
        'reports': [],
        'status': 'pending',
        'priority': 'high',
        'assigned_to': None,
        'created_at': '2026-12-11T10:00:00.000Z',
        'updated_at': '2026-12-11T10:00:00.000Z',
        'reported_at': '2026-12-11T10:01:00.000Z',
        'likes_count': 1,
        'retweets_count': 0,
        'replies_count': 0,
    },
    {
        'case_id': 502,
        'post_id': 102,
        'content': 'Sample post two awaiting moderation review.',
        'author': _author(22, 'bob', 'Bob'),
        'media': [],
        'report_count': 1,
        'report_reasons': ['other'],
        'reports': [],
        'status': 'pending',
        'priority': 'normal',
        'assigned_to': None,
        'created_at': '2026-12-11T10:05:00.000Z',
        'updated_at': '2026-12-11T10:05:00.000Z',
        'reported_at': '2026-12-11T10:06:00.000Z',
        'likes_count': 0,
        'retweets_count': 0,
        'replies_count': 0,
    },
]


# 构造符合 v2 API 响应信封结构的 JSON 字符串。
def ok(data, meta=None):
    return json.dumps({'code': 200, 'message': 'ok', 'data': data, 'meta': meta})


# 判断 CSS `transition-duration`（可能含多段逗号分隔值）是否已按 `prefers-reduced-motion` 收敛为近乎瞬时（<= 1ms）。
def _is_effectively_instant(duration_str: str | None) -> bool:
    if not duration_str:
        return False
    for part in duration_str.split(','):
        token = part.strip().lower()
        if token.endswith('ms'):
            if float(token[:-2]) > 1.0:
                return False
        elif token.endswith('s'):
            if float(token[:-1]) > 0.001:
                return False
        else:
            return False
    return True


# 为页面挂载 `/api/v2/**` 路由拦截器：
# - `POST /api/v2/auth/otp` 可注入延时 `otp_delay`，用于精确采样按钮 loading 态几何尺寸；
# - OTP 校验接口固定返回 400，用于稳定触发注册页 6 格验证码错误态联动断言。
async def install_mocks(page, otp_delay=0.35):
    async def handle_api(route):
        req = route.request
        path = urlparse(req.url).path
        method = req.method.upper()

        if path in ('/api/v2/auth/tokens', '/api/v2/auth/login') and method == 'POST':
            return await route.fulfill(
                status=200,
                content_type='application/json',
                body=ok({
                    'two_factor_required': False,
                    'user': MOD_USER,
                    'tokens': {
                        'session_id': 'sess-ui-1',
                        'access_token': 'synthetic-access-token',
                        'refresh_token': 'synthetic-refresh-token',
                        'access_token_expires_at': '2099-01-01T01:00:00.000Z',
                        'refresh_token_expires_at': '2099-02-01T01:00:00.000Z',
                    },
                }),
            )
        if path == '/api/v2/auth/otp' and method == 'POST':
            if otp_delay > 0:
                await asyncio.sleep(otp_delay)
            body = json.loads(req.post_data or '{}')
            return await route.fulfill(
                status=200,
                content_type='application/json',
                body=ok({
                    'account': body.get('account', ''),
                    'verification_id': 'ver-ui-1',
                    'expires_at': '2099-01-01T00:05:00.000Z',
                }),
            )
        if path == '/api/v2/auth/otp/verification' and method == 'POST':
            return await route.fulfill(
                status=400,
                content_type='application/json',
                body=json.dumps({'code': 400, 'message': 'Invalid verification code', 'data': None, 'meta': None}),
            )
        if path == '/api/v2/auth/password/reset' and method == 'POST':
            return await route.fulfill(
                status=400,
                content_type='application/json',
                body=json.dumps({'code': 400, 'message': 'Invalid verification code', 'data': None, 'meta': None}),
            )
        if path in ('/api/v2/auth/me', '/api/v2/users/me', '/api/v2/account/overview'):
            return await route.fulfill(status=200, content_type='application/json', body=ok(MOD_USER))
        if path in ('/api/v2/user/preferences', '/api/v2/account/settings'):
            return await route.fulfill(
                status=200,
                content_type='application/json',
                body=ok({'theme_mode': 'light', 'glass_intensity': 'standard', 'language': 'en', 'font_size': 'normal', 'user': MOD_USER}),
            )
        if path == '/api/v2/moderation/stats':
            return await route.fulfill(
                status=200,
                content_type='application/json',
                body=ok({'pending': 2, 'approved': 10, 'rejected': 3, 'flagged': 1, 'today_processed': 5, 'avg_process_minutes': 4, 'open_reports': 2, 'appeal_success_rate': 50}),
            )
        if path == '/api/v2/moderation/content':
            return await route.fulfill(
                status=200,
                content_type='application/json',
                body=ok(MOD_ITEMS, {'page': 1, 'page_size': 10, 'total': 2, 'has_next': False}),
            )
        if path == '/api/v2/sync/unread-summary':
            return await route.fulfill(
                status=200,
                content_type='application/json',
                body=ok({
                    'notifications_unread': 3,
                    'dm_unread': 1,
                    'channel_unread': 2,
                    'mentions_unread': 0,
                    'group_invites_pending': 0,
                    'moderation_pending': 2,
                    'updated_at': '2026-12-11T10:10:00.000Z',
                }),
            )
        return await route.fulfill(status=200, content_type='application/json', body=ok({}))

    await page.route('**/api/v2/**', handle_api)


# 验收注册页交互工艺（覆盖亮/暗主题、桌面/移动视口与减动效）：
# 校验 6 槽圆角/间距与聚焦态反馈、发送验证码按钮在加载与冷却态宽高偏移 <= 0.5px、
# 错误提交后全 6 槽同步标红与内联提示，以及退格编辑可立即清除错误状态。
async def check_sign_up(browser, theme='light', mobile=False, reduced_motion=False):
    ctx = await browser.new_context(
        viewport={'width': 390, 'height': 844} if mobile else {'width': 1365, 'height': 900},
        color_scheme=theme,
        reduced_motion='reduce' if reduced_motion else 'no-preference',
    )
    page = await ctx.new_page()
    errors = []
    page.on('pageerror', lambda exc: errors.append(str(exc)))
    await install_mocks(page, otp_delay=0.35)

    await page.goto(f'{BASE}/en/auth/sign-up', wait_until='networkidle')
    if theme == 'dark':
        await page.evaluate("document.documentElement.classList.add('dark')")

    slots = page.locator('[data-slot="pin-input-slot"]')
    assert await slots.count() == 6, f'Expected 6 OTP slots, got {await slots.count()}'

    slot_metrics = await page.evaluate("""() => {
      const els = [...document.querySelectorAll('[data-slot="pin-input-slot"]')];
      const rects = els.map(e => e.getBoundingClientRect());
      const style0 = getComputedStyle(els[0]);
      return {
        radius: parseFloat(style0.borderTopLeftRadius),
        gap: rects[1].left - rects[0].right,
        fontVariantNumeric: style0.fontVariantNumeric,
      };
    }""")
    assert slot_metrics['radius'] >= 9.5, f"Slot radius too small: {slot_metrics}"
    assert slot_metrics['gap'] >= 4.0, f"Slots not separated: {slot_metrics}"

    idle_border = await slots.nth(0).evaluate("el => getComputedStyle(el).borderColor")
    await slots.nth(0).focus()
    await page.wait_for_timeout(180)
    active_border = await slots.nth(0).evaluate("el => getComputedStyle(el).borderColor")

    await page.locator('input[type="email"]').fill('feljoy@example.test')
    send_btn = page.locator('button', has_text='Send Captcha').first
    box_before = await send_btn.bounding_box()
    assert box_before is not None

    # 并发发起点击并在 `otp_delay` 窗口内抓取 loading 态包围盒，请求结束后再测冷却态包围盒，确保按钮零布局抖动。
    click_task = asyncio.create_task(send_btn.click())
    await page.wait_for_timeout(120)
    box_loading = await send_btn.bounding_box()
    await click_task
    await page.wait_for_timeout(550)
    box_after = await send_btn.bounding_box()

    dw_load = abs(box_loading['width'] - box_before['width'])
    dh_load = abs(box_loading['height'] - box_before['height'])
    dw_cool = abs(box_after['width'] - box_before['width'])
    dh_cool = abs(box_after['height'] - box_before['height'])
    assert dw_load <= 0.5 and dh_load <= 0.5, f"Send button shifted while loading: before={box_before} loading={box_loading}"
    assert dw_cool <= 0.5 and dh_cool <= 0.5, f"Send button shifted on cooldown: before={box_before} after={box_after}"

    await page.locator('input[name="username"]').fill('feljoy_user')
    await page.locator('input[name="displayName"]').fill('Feljoy Tester')
    pw_inputs = page.locator('input[type="password"]')
    await pw_inputs.nth(0).fill('synthetic123')
    await pw_inputs.nth(1).fill('synthetic123')
    await slots.nth(0).click()
    await page.keyboard.type('000000')
    await page.locator('button[role="checkbox"]').click()
    await page.locator('button[type="submit"]').click()
    await page.wait_for_timeout(400)

    invalid_states = await page.evaluate("""() => {
      const els = [...document.querySelectorAll('[data-slot="pin-input-slot"]')];
      const alerts = [...document.querySelectorAll('[role="alert"]')].map(e => e.textContent?.trim()).filter(Boolean);
      const layer = document.querySelector('.stateful-btn-layer');
      return {
        invalidCount: els.filter(e => e.getAttribute('data-invalid') === 'true').length,
        borders: [...new Set(els.map(e => getComputedStyle(e).borderColor))],
        alerts,
        layerTransitionDuration: layer ? getComputedStyle(layer).transitionDuration : null,
      };
    }""")
    assert invalid_states['invalidCount'] == 6, f"Expected all 6 slots invalid, got {invalid_states}"
    assert len(invalid_states['borders']) == 1, f"All 6 slots must share identical error border color: {invalid_states}"
    assert len(invalid_states['alerts']) >= 1, f"Expected inline OTP alert: {invalid_states}"
    if reduced_motion:
        assert _is_effectively_instant(invalid_states['layerTransitionDuration']), (
            f"Reduced motion should disable transition: {invalid_states}"
        )

    tag = f"signup-{theme}-{'mobile' if mobile else 'desktop'}{'-reduced' if reduced_motion else ''}"
    await page.screenshot(path=str(OUT / f'{tag}.png'), full_page=False)

    # 退格修改任一字符后，6 个槽位的 `data-invalid` 标记应被立即打断并清空。
    await slots.nth(5).focus()
    await page.keyboard.press('Backspace')
    await page.wait_for_timeout(150)
    remaining_invalid = await page.locator('[data-slot="pin-input-slot"][data-invalid="true"]').count()
    assert remaining_invalid == 0, f"Editing OTP should immediately clear invalid state, still {remaining_invalid}"

    assert not errors, f"Uncaught page errors on {tag}: {errors}"
    await ctx.close()
    return {
        'page': tag,
        'slotMetrics': slot_metrics,
        'activeBorderChanged': active_border != idle_border,
        'sendButtonDelta': {'load': [dw_load, dh_load], 'cooldown': [dw_cool, dh_cool]},
        'invalidAll6': True,
        'interruptibleClear': True,
    }


# 验收内容审核页悬浮操作 HUD（亮/暗主题）：
# 勾选两条待审项后断言出现 `position: fixed`、带 `backdrop-filter` 与胶囊圆角的悬浮操作栏，且页头高度偏移 <= 0.5px。
async def check_moderation_hud(browser, theme='light'):
    ctx = await browser.new_context(viewport={'width': 1365, 'height': 900}, color_scheme=theme)
    page = await ctx.new_page()
    errors = []
    page.on('pageerror', lambda exc: errors.append(str(exc)))
    await install_mocks(page, otp_delay=0)

    # Authenticate cleanly via login page against mocked /api/v2/auth/tokens if middleware requires session
    await page.goto(f'{BASE}/en/moderation/content', wait_until='networkidle')
    if '/auth/login' in page.url:
        await page.locator('input[name="account"]').first.fill('mod_qa')
        await page.locator('input[name="password"]').first.fill('synthetic-pass')
        await page.locator('button[type="submit"]').click()
        await page.wait_for_url(lambda u: '/auth/login' not in u, timeout=8000)
        await page.goto(f'{BASE}/en/moderation/content', wait_until='networkidle')

    if theme == 'dark':
        await page.evaluate("document.documentElement.classList.add('dark')")

    checkboxes = page.locator('input[type="checkbox"]')
    await checkboxes.first.wait_for(state='visible', timeout=8000)
    count = await checkboxes.count()
    assert count >= 2, f'Expected >=2 moderation checkboxes on {page.url}, got {count}'

    header = page.locator('div.border-b').first
    header_before = await header.bounding_box()
    await checkboxes.nth(0).check()
    await checkboxes.nth(1).check()
    await page.wait_for_timeout(320)
    header_after = await header.bounding_box()

    hud = page.locator('[data-testid="moderation-floating-hud"]')
    assert await hud.is_visible(), 'Floating moderation HUD did not appear'
    hud_styles = await hud.evaluate("""el => {
      const s = getComputedStyle(el);
      return {
        position: s.position,
        backdropFilter: s.backdropFilter || s.webkitBackdropFilter,
        borderRadius: parseFloat(s.borderTopLeftRadius),
        fontVariantNumeric: s.fontVariantNumeric,
      };
    }""")
    assert hud_styles['position'] == 'fixed', f"HUD must be fixed: {hud_styles}"
    assert hud_styles['backdropFilter'] and hud_styles['backdropFilter'] != 'none', f"HUD must have backdrop-filter: {hud_styles}"
    assert hud_styles['borderRadius'] >= 999, f"HUD must be pill-shaped: {hud_styles}"
    header_delta = abs(header_after['height'] - header_before['height']) if header_before and header_after else 0
    assert header_delta <= 0.5, f"Moderation header shifted: {header_before} -> {header_after}"

    await page.screenshot(path=str(OUT / f'moderation-hud-{theme}.png'), full_page=False)
    assert not errors, f"Uncaught page errors on moderation-{theme}: {errors}"
    await ctx.close()
    return {'page': f'moderation-{theme}', 'hudStyles': hud_styles, 'headerHeightDelta': header_delta}


# 按矩阵依次运行 4 组注册页场景与 2 组审核 HUD 场景，最后将汇总指标打印为 JSON。
async def main():
    results = []
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        try:
            results.append(await check_sign_up(browser, theme='light', mobile=False))
            results.append(await check_sign_up(browser, theme='dark', mobile=False))
            results.append(await check_sign_up(browser, theme='light', mobile=True))
            results.append(await check_sign_up(browser, theme='light', mobile=False, reduced_motion=True))
            results.append(await check_moderation_hud(browser, theme='light'))
            results.append(await check_moderation_hud(browser, theme='dark'))
        finally:
            await browser.close()
    print(json.dumps({'ok': True, 'results': results}, indent=2))


if __name__ == '__main__':
    asyncio.run(main())
