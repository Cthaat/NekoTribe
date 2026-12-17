# W1 阶段前端视觉与交互自动化验收脚本：驱动 Playwright Chromium 访问本地 Nuxt 预览服务，
# 通过网络路由拦截注入合成的帖子/群组/聊天 API 与 SVG 测试图，消除外部后端依赖与非确定性。
# 覆盖三组验收：1) 视口×主题×玻璃档位×无障碍偏好全矩阵；2) 原生/降级路由过渡与触摸手势；3) 多页面灯箱缩放与动态缩略图归位动画。
"""Check the Nuxt preview with synthetic local media and Playwright Chromium."""
from pathlib import Path
from urllib.parse import urlsplit, quote, parse_qs
from itertools import product
from playwright.sync_api import sync_playwright,expect
import json, sys, re, os

from tempfile import mkdtemp

# 产物输出目录与目标预览地址，支持通过环境变量覆盖以便 CI 归档
root = Path(os.environ.get('W1_ARTIFACTS') or mkdtemp(prefix='nuxt-w1-'))
root.mkdir(parents=True, exist_ok=True)
base = os.getenv('W1_PREVIEW_URL', 'http://127.0.0.1:43191')
# 构造跨帖子流、群组动态、详情页与聊天频道复用的合成夹具数据
stamp = '2026-01-02T09:00:00Z'
user = dict(user_id=8, username='aoi',display_name='Aoi',avatar_url='/avatars/avatar1.png',relationship={'relation':'none'})
media = [dict(media_id=i,public_url=f'/w1-image-{i}.png',media_type='image',mime_type='image/png',file_name=f'study-{i}.png',file_size=1200,alt_text=f'Sample {i}') for i in [1,2]]
post = dict(post_id=181,author=user,location='',language='zh',content='清晨的色彩练习',post_type='original',visibility='public',media=media,tags=[],mentions=[],viewer_state={},stats=dict.fromkeys(['likes_count','comments_count','replies_count','retweets_count','views_count'],0),created_at=stamp,updated_at=stamp)
group = dict(post_id=182,group_id=9,group_name='Studio',author=user,content='色彩练习',media_urls=[x['public_url'] for x in media],created_at=stamp)

# 拦截 /api/v2/** 请求，按路径返回统一信封格式的合成业务响应（含分页元信息）
def fixture(route):
    path = urlsplit(route.request.url).path
    data = [post] if path in ['/api/v2/posts','/api/v2/posts/trending'] else [group] if path=='/api/v2/feed/groups' else post if path==f"/api/v2/posts/{post['post_id']}" else []
    if path=='/api/v2/chat/groups':
        data=[dict(group_id=9,name='Studio',membership={'can_manage':False},unread_count=0,channel_count=1)]
    elif path=='/api/v2/chat/groups/9/channels':
        data=[dict(group_id=9,channel_id=17,name='sketch',type='text',is_private=False,unread_count=0,is_muted_by_me=False)]
    elif path=='/api/v2/chat/channels/17/messages':
        data=[dict(message_id=197,is_deleted=False,group_id=9,channel_id=17,message_type='text',content='关于晨光',author=user,media=media,reactions=[],created_at=stamp)]
    route.fulfill(json=dict(code=200,success=True,message='ok',data=data,meta={'total':len(data),'page':1,'page_size':int(parse_qs(urlsplit(route.request.url).query).get('page_size',[20])[0]),'has_next':False}))
# 初始化隔离的浏览器上下文与页面：注入主题/玻璃偏好 Cookie、屏蔽实时 WebSocket、替换媒体为本地 SVG，
# 通过 CDP 仿真 prefers-reduced-motion/transparency 媒体特性，并根据 fallback 决定屏蔽或埋点观测 View Transition。
def setup(browser,mobile,theme,glass,motion,trans,fallback=False):
    size={'width':390,'height':844} if mobile else {'width':1280,'height':850}
    ctx=browser.new_context(viewport=size,is_mobile=mobile,has_touch=mobile,locale='zh-CN',color_scheme=theme)
    pref=dict(theme_mode=theme,glass_intensity=glass,language='zh',font_size='normal',user={'id':7,'username':'w1','name':'W1','avatarUrl':''},authSession=None)
    ctx.add_cookies([dict(name='user-preferences-and-auth',value=quote(json.dumps(pref,separators=(',',':'))),url=base)])
    ctx.route('**/api/v2/**', fixture)
    ctx.route_web_socket('**/_ws',lambda ws: None)
    # 拦截测试图片与头像请求为高对比度 SVG，避免外部资源抖动并便于校验图片尺寸与加载状态
    def img(route):
        color='#417e85' if '1.png' in route.request.url else '#e7a564'
        route.fulfill(content_type='image/svg+xml',body=f'<svg xmlns="http://www.w3.org/2000/svg" width="800" height="440"><rect width="800" height="440" fill="{color}"/><circle cx="420" cy="200" r="142" fill="#f6dfba"/><path d="M0 440 L240 270 L440 400 L650 290 L800 380 V440Z" fill="#314b60"/></svg>')
    ctx.route(re.compile(r'/(?:w1-image-\d+|storage/default-avatar|avatars/avatar1)\.png$'),img)
    page=ctx.new_page()
    cdp=ctx.new_cdp_session(page)
    cdp.send('Emulation.setEmulatedMedia',{'features':[{'name':'prefers-reduced-motion','value':'reduce' if motion else 'no-preference'},{'name':'prefers-reduced-transparency','value':'reduce' if trans else 'no-preference'},{'name':'prefers-color-scheme','value':theme}]})
    # fallback=True 强制移除 startViewTransition 验证 Vue 过渡降级路径；否则包装原生 API 记录 ready 次数
    if fallback: page.add_init_script("Object.defineProperty(document,'startViewTransition',{value:undefined})")
    else: page.add_init_script("""window.vt=[];const native=document.startViewTransition?.bind(document); if(native) document.startViewTransition=(args)=>{const t=native(args);t.ready.then(()=>window.vt.push('ready')).catch(e=>window.vt.push(e.name));return t}""")
    errors=[]
    page.on('console',lambda m: errors.append(m.text[:220]) if m.type=='error' and re.search(r'(?:TypeError|ReferenceError|SyntaxError)',m.text) else None)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.set_default_timeout(20000)
    page.goto(base+'/zh',wait_until='domcontentloaded')
    page.locator('html[data-glass-intensity]').wait_for(state='attached')
    return ctx,page,errors

# 返回元素边界框的几何中心坐标 (cx, cy)，供鼠标拖拽与 CDP 触摸事件定位
def center(el):
    r=el.bounding_box()
    return r['x']+r['width']/2,r['y']+r['height']/2

# 轮询等待灯箱内目标索引图片加载完成、所有 CSS/WAAPI 动画结束且舞台变换矩阵收敛到期望缩放比
def settled_scale(page, index, scale=1):
    return page.wait_for_function("""([path, scale]) => {
        const img = document.querySelector('.lightbox-content img');
        if (!img?.naturalWidth || new URL(img.currentSrc).pathname !== path) return false;
        const stage = img.parentElement;
        const m = new DOMMatrix(getComputedStyle(stage).transform);
        return !img.getAnimations().length && !stage.getAnimations().length && Math.abs(m.a - scale) < .01 &&
          Math.abs(m.d - scale) < .01 && Math.abs(m.m41) < .5 && Math.abs(m.m42) < .5 && m.a;
    }""", arg=[media[index]['public_url'],scale],timeout=10000).json_value()

# 点击缩略图打开灯箱并等待首张图进入稳定态，返回灯箱图片定位器
def open_image(page, thumb):
    thumb.click()
    settled_scale(page, 0)
    return page.locator('.lightbox-content img')

# 执行单个视觉与交互矩阵用例：校验主题/玻璃/减弱动态与透明配置、分段滑块居中与按压缩放、
# 以及灯箱双击 2x 缩放、方向键切图和 Esc 关闭；异常时保存诊断截图并打印页面文本。
def run(browser,mobile,theme,glass,motion,trans):
    label='w1-{}-{}-{}-m{}t{}'.format('mobile' if mobile else 'desktop',theme,glass,int(motion),int(trans))
    ctx,p,errors=setup(browser,mobile,theme,glass,motion,trans)
    try:
        # 验证分段控制器键盘导航（ArrowRight / Home）与 aria-selected 状态同步
        seg=p.locator('[role=tablist].liquid-scrub')
        thumbs=p.locator('button[data-media-url]')
        seg.locator('[role=tab]').nth(0).focus()
        p.keyboard.press('ArrowRight')
        expect(seg.locator('[role=tab]').nth(1)).to_have_attribute('aria-selected','true')
        p.keyboard.press('Home')
        thumbs.first.wait_for()
        p.wait_for_timeout(380)
        # 校验滑块指示条中心对齐误差、卡片禁用毛玻璃、以及减弱透明模式下去除高光与 Dock backdropFilter
        state=p.evaluate("""() => {const sel=s=>document.querySelector(s), cs=e=>getComputedStyle(e), pill=sel('[role=tablist] .scrub-pill'), btn=sel('[role=tab][aria-selected=true]'), r=pill.getBoundingClientRect(), b=btn.getBoundingClientRect();return {dark:document.documentElement.classList.contains('dark'),glass:document.documentElement.dataset.glassIntensity,reducedMotion:matchMedia('(prefers-reduced-motion:reduce)').matches,reducedTransparency:matchMedia('(prefers-reduced-transparency:reduce)').matches,alignment:Math.abs(r.x+r.width/2-b.x-b.width/2),dockFilter:cs(sel('nav.liquid-glass-dock')).backdropFilter,cardFilter:cs(sel('article.bento-card')).backdropFilter,glint:cs(pill).backgroundImage,transition:cs(pill).transitionDuration}}""")
        assert state['dark']==(theme=='dark') and state['glass']==glass and state['reducedMotion']==motion and state['reducedTransparency']==trans,state
        assert state['alignment']<.5 and state['cardFilter']=='none',state
        assert (state['glint']=='none')==trans and (not trans or state['dockFilter']=='none'),state
        p.screenshot(path=root/(label+'.png'),timeout=12000)
        # 模拟按压并拖拽分段滑块，验证非减弱动态下的 1.08x 弹性放大与释放后的选项提交
        x,y=center(seg.locator('button').nth(0))
        end,_=center(seg.locator('button').nth(1))
        p.mouse.move(x,y); p.mouse.down(); p.mouse.move(end,y,steps=6)
        p.wait_for_timeout(75)
        pressed=seg.locator('.scrub-pill').evaluate("""e=>{const m=new DOMMatrix(getComputedStyle(e).transform);return {sx:m.a,sy:m.d,glint:getComputedStyle(e).backgroundImage}}""")
        assert abs(pressed['sx']*pressed['sy']-(1 if motion else 1.08**2))<.02,pressed
        p.mouse.up()
        expect(seg.locator('button').nth(1)).to_have_attribute('aria-selected','true')
        seg.locator('button').nth(0).click()
        # 验证灯箱双击缩放至 2x、右方向键切换下一张并复位缩放、以及 Esc 关闭
        image=open_image(p,thumbs.first)
        image.dblclick()
        scale=settled_scale(p,0,2)
        p.keyboard.press('ArrowRight')
        settled_scale(p,1)
        p.keyboard.press('Escape')
        image.wait_for(state='hidden')
        assert not errors,errors
        return dict(case=label,**state,pressed=pressed,zoom=scale,pageErrors=errors)
    except Exception:
        p.screenshot(path=root/'w1-diagnostic.png')
        print(p.url,p.locator('body').inner_text()[:1200],errors,flush=True)
        raise
    finally: ctx.close()

# 移动端触摸手势与路由过渡专项验收：
# 覆盖 touchCancel 回滚、灯箱下拉取消/关闭、Dock 点击与滑动切页方向标记（forward/back）、
# 以及原生 View Transition（fallback=False）与降级双页并发过渡帧（fallback=True）验证。
def route_case(browser,fallback):
    ctx,p,errors=setup(browser,True,'light','standard',False,False,fallback)
    # 持续在 rAF 中监测同时存在 page-leave-active 与 page-enter-active 的过渡重叠帧
    p.evaluate("""() => {window.framesSeen=[];function record(){if(document.querySelector('.page-leave-active')&&document.querySelector('.page-enter-active'))framesSeen.push({direction:document.documentElement.dataset.tabDirection,layout:document.querySelectorAll('[data-page-content]').length});requestAnimationFrame(record)}record()}""")
    dock=p.locator('nav.liquid-glass-dock')
    cdp=ctx.new_cdp_session(p)
    seg=p.locator('[role=tablist].liquid-scrub')
    a,b=seg.locator('button').nth(0),seg.locator('button').nth(1)
    # 分段器触摸中途被系统 touchCancel 打断时应保持原选中项并清除按压态
    x,y=center(a); xx,_=center(b)
    for kind,px in [('touchStart',x),('touchMove',xx),('touchCancel',None)]:
        points=[] if px is None else [dict(x=px,y=y)]
        cdp.send('Input.dispatchTouchEvent',dict(type=kind,touchPoints=points))
    assert a.get_attribute('aria-selected')=='true'
    assert seg.get_attribute('data-pressed')=='false'
    # 灯箱纵向拖拽：touchCancel 时应回弹至原位，touchEnd 超过阈值时应关闭灯箱
    image=open_image(p,p.locator('button[data-media-url]').first)
    for ending in ['touchCancel','touchEnd']:
        x,y=center(image)
        for kind,py in [('touchStart',y),('touchMove',y+70),('touchMove',y+160),(ending,None)]:
            cdp.send('Input.dispatchTouchEvent',dict(type=kind,touchPoints=[] if py is None else [dict(x=x,y=py)]))
        if ending=='touchCancel':
            settled_scale(p,0)
        else:
            image.wait_for(state='hidden')
    # 沿 Dock 依次前向/后向导航，校验 data-tab-direction、单内容根节点不变量及发现页 Tab 滑块对齐
    dirs=[]
    for idx,path,direction in [(1,'/groups/discover','forward'),(3,'/chat','forward'),(1,'/groups/discover','back'),(0,'/','back')]:
        item=dock.locator('a').nth(idx)
        # 索引 3（/chat）采用在 Dock 上横滑手势触发，其余采用点击导航
        if idx==3:
            old=dock.locator('a[aria-current="page"]').first
            x,y=center(old); xx,_=center(item)
            for kind,px in [('touchStart',x),('touchMove',(x+xx)/2),('touchMove',xx)]:
                cdp.send('Input.dispatchTouchEvent',dict(type=kind,touchPoints=[dict(x=px,y=y)]))
            p.wait_for_timeout(120)
            cdp.send('Input.dispatchTouchEvent',dict(type='touchEnd',touchPoints=[]))
        else: item.click()
        p.wait_for_function(r"s=>location.pathname.replace(/^\/(en|zh)(?=\/|$)/,'').replace(/\/$/,'') === s.replace(/\/$/,'')",arg=path)
        p.wait_for_timeout(500)
        assert p.locator('html').get_attribute('data-tab-direction')==direction
        assert p.locator('[data-page-content]').count()==1
        if path=='/groups/discover':
            pill=p.locator('.tabs-pill').first
            pill.wait_for()
            selected=p.locator('[data-slot=tabs-trigger][data-state=active]').first
            for n in [0,1]:
                assert abs(center(pill)[n]-center(selected)[n])<.5
        dirs.append(direction)
    frames=p.evaluate('window.framesSeen')
    native=p.evaluate('window.vt || []')
    # 降级模式要求捕获到并发过渡帧，原生模式要求 4 次路由切换均成功进入 View Transition ready
    if fallback: assert frames,('no concurrent frames',frames)
    else: assert native.count('ready')>=4,native
    assert not errors,errors
    ctx.close()
    return {'fallback':fallback,'directions':dirs,'overlapFrames':frames,'native':native}

# 单入口灯箱验收：验证轻度下拉回弹、切图至第二张后动态位移源缩略图，
# 并断言 Esc 关闭瞬间舞台的 FLIP 变换矩阵精确对齐移动后的缩略图位置与缩放比。
def gallery(page,origin,scope):
    img=open_image(page,scope.locator(f'button[data-media-url$="{media[0]["public_url"]}"]'))
    stage=img.locator('..')
    x,y=center(img)
    # 拖拽距离未达关闭阈值时应实时跟手位移，松手后平滑回弹至 1x 原位
    page.mouse.move(x,y);page.mouse.down();page.mouse.move(x,y+55,steps=5)
    page.wait_for_function("() => new DOMMatrix(getComputedStyle(document.querySelector('.lightbox-content img').parentElement).transform).m42 > 20",timeout=10000)
    page.mouse.up()
    settled_scale(page,0)
    page.keyboard.press('ArrowRight')
    settled_scale(page,1)
    # The thumbnail can move between opening and closing (viewport, reflow, or scroll).
    current=scope.locator(f'button[data-media-url$="{media[1]["public_url"]}"]')
    current.evaluate("e=>e.style.translate='18px 0px'")
    r=current.bounding_box()
    dst=stage.locator('..').bounding_box()
    handle=stage.element_handle()
    page.keyboard.press('Escape')
    result=page.wait_for_function("""e => { const m=new DOMMatrix(e.style.transform);
        return !m.isIdentity && [m.m41,m.m42,m.a,m.d]; }""",arg=handle,timeout=10000).json_value()
    # 校验关闭动画首帧的 X/Y 平移量与宽/高缩放比与目标缩略图几何误差在容限内
    for axis,size,shift,ratio in [('x','width',result[0],result[2]),('y','height',result[1],result[3])]:
        assert abs(shift-(r[axis]+r[size]/2-dst[axis]-dst[size]/2))<1,(result,r,dst)
        assert abs(ratio-r[size]/dst[size])<.02,(result,r,dst)
    img.wait_for(state='hidden')
    return dict(surface=origin,closeTransform=result,liveThumb=r,layoutRect=dst)

# 跨四个业务入口（首页动态、群组帖、帖子详情、聊天消息）依次运行灯箱回归检查并落盘 JSON 报告
def check_galleries(b):
    ctx,p,errors=setup(b,False,'dark','subtle',False,False)
    main=p.locator('main[data-page-content]')
    results=[gallery(p,'feed',main.locator('article.bento-card').first)]
    p.locator('[role=tablist].liquid-scrub button').last.click()
    results.append(gallery(p,'group post',main.locator('[class~="group/post"]').first))
    p.goto(f"{base}/zh/tweet/{post['post_id']}",wait_until='domcontentloaded')
    results.append(gallery(p,'post detail',main.locator('article.bento-card').first))
    p.goto(base+'/zh/chat',wait_until='domcontentloaded')
    results.append(gallery(p,'chat',main.locator('[data-chat-content-panel]')))
    assert not errors,errors
    (root/'w1-galleries.json').write_text(json.dumps(results,indent=2))
    ctx.close()


# CLI 入口：生成 32 组视觉/无障碍笛卡尔积（传入 --probe 时仅跑首条快检），随后执行路由过渡与多入口灯箱验收
if __name__=='__main__':
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel=os.getenv('W1_CHROME_CHANNEL'),headless=True,args=['--disable-background-networking'])
        print('Artifacts:',root,flush=True)
        cases=list(product([True,False],['light','dark'],['standard','subtle'],[False,True],[False,True]))
        results=[]
        for case in cases[:1] if '--probe' in sys.argv else cases:
            row=run(browser,*case)
            print(row['case'],row['alignment'],flush=True)
            results.append(row)
            (root/'w1-matrix.json').write_text(json.dumps(results,indent=2))
        (root/'w1-routes.json').write_text(json.dumps([route_case(browser,f) for f in [False,True]],indent=2))
        check_galleries(browser)
        browser.close()
