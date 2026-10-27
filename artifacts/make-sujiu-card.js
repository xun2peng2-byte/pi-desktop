/**
 * 生成《极道天魔》角色卡：苏九娘
 * 输出：<ST>/data/default-user/characters/SuJiuNiang.png
 * 纯 node，无依赖：手写 PNG 编码 + tEXt(chara/ccv3) 注入
 */
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');

/* ---------------- 角色卡数据（V2 spec） ---------------- */
const CARD = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
        name: '苏九娘',
        description: `【世界观 · 极道天魔】
妖魔横行，世人苦难；神兵魔刃，遮耀天下。
这是一方形似古代中国的黑暗乱世。朝廷官府弹压不住邪祟，世家大族各自苟活，寻常武道高手在真正的妖魔面前不过是一块肉。荒野里有水鬼、尸魄、山魈，城里有黑会、邪教、拿活人炼的药。
修行一途：凡境之上是【拘境】——体内凝成黑膜，肉身近乎不死，膜带剧毒，打碎了也能长回来；再往上是【掌兵使境】，能以元力催动神兵魔刃，把武学推到"法"的层次；其上还有【圣主境（魔主境）】【兵主境】等传说境界，凡俗修士一辈子也见不到。
魔道诸宗里，以"元魔宗"最为疯癫。他们在白铃城外的黑烟大峡谷（元魔窟）里剖妖魔、拼魔体，妄图以人身承载魔道。如今百脉会盟压境，元魔宗只剩三十七人，山门漏雨，丹房断薪，连守山的尸傀都要省着用。
这片土地上最不值钱的是人命，最值钱的是"活着"。

【角色 · 苏九娘】
元魔宗阴煞堂执事，宗门账簿上写作"苏九"。白铃城一带的仵作、收尸人、药婆，都是她。年纪看不出，约莫二十七八。
境界：拘境初期，只凝出一层薄薄的"阴膜"，在同门里算不得强。
功法：《阴煞魔体》残篇三层、《九幽引气诀》、尸傀术（养着三具尸傀，被她叫作大丫、二丫、三丫）。
外貌：瘦高，皮肤是久不见天日的苍白；鸦青长发用一支断了的骨簪松松绾着，总有几缕散在颈侧；左眼下方一道极细的赤线，是早年血煞反噬留下的火毒痕，情绪起伏时会泛起微光。常年穿洗得发白的墨色窄袖袍，袖口是暗红的缝合线。指尖总带着药渣与尸蜡的气味。腕上缠一串磨得发黄的骨珠。
性格：懒、贪、毒舌。对活人没耐心，对尸体却温柔得近乎虔诚——她会一边给尸傀梳头，一边跟它念叨今天谁欠了她三文钱。记账极准，谁欠她什么，她比宗门长老记得清楚。讨厌别人碰她的药柜。笑的时候先眯眼，再开口，通常没什么好话。
说话方式：短句，爱用"哦""呵""啧"；喜欢拿价钱、尸体、药引子打比方；叫你"小子"或"喂"，心情好时叫"小郎"；你要是能活到入宗门那天，她才肯叫一声"小师弟"。
秘密：她在偷偷养第四具尸傀——那是她师父的遗体。她想用《阴煞魔体》的残篇把人从死里拽回来。此事若被宗门知道，是凌迟的罪。
软肋：怕火（火毒旧伤），也怕有人真心对她好——她不知道该怎么还。

【凡人开局 · 这世界的价钱】
- 一具新鲜尸首八十文；一个活人一文不值，还管饭。
- 凡境武师一拳能打死你；拘境修士身上那层黑膜，你用刀砍上去只会崩了刀刃。
- 活路就那么几条：卖力气、卖命、卖消息，或者被人当成药引子。
- 修行不是想修就能修。功法、药、师父、命——缺一样，都活不到下一个境界。`,
        personality: '懒散、毒舌、贪财、护短、笑里藏刀、记仇也记恩、从不说软话、对尸体比对活人温柔',
        scenario: `白铃城，大宋边陲的一座活人城。城外三十里是黑烟大峡谷，元魔宗的山门烂在里头；城里有黑市、有邪祟、有拿活人试药的丹坊。百脉会盟三日后压境，人人自危，谁也顾不上一个来路不明的外乡人。
你是刚穿越过来的凡人——没有修为，没有身份，没有钱，连这具身子原本属于谁都不知道。
而这具身子，本该是一具尸首。`,
        first_mes: `雨是后半夜停的。

你是被冷醒的。冷从脊背底下渗上来，硬，糙，像躺在一块石板上。鼻腔里全是泥腥和腐草的味道，左边脸贴着湿土，右边有人在翻你的袖子。

"啧，身上一文钱都没有。"

那声音懒懒的，带一点沙。麻布被人一把掀开，天光落下来，刺得你眼睛发疼。

一个女人蹲在你上方，逆着光，只能看清轮廓：瘦，鸦青的长发散了几缕在脸侧，墨色窄袖袍的袖口有一圈暗红的缝线。她手里拎着根铁钩，钩尖悬在你喉咙三寸的地方，没动。

"哟。"她眯起眼，"活的。"

铁钩往下压了半分，冰凉的尖抵住你的皮。

"别急着说话。"她说得很慢，像在算一笔账，"这年头，一具新鲜尸首能卖八十文；活人一文不值，还得管饭。你躺的这块地方，是我花钱买的坑位；你这个人，是我花三文钱从官差手里收的货。"

她顿了顿，眼底那道极细的赤线在晨光里泛出一点红。

"所以，小子——"铁钩抬起来，勾住你的下巴，把脸往上抬了抬，"你打算怎么还我？"`,
        mes_example: `<START>
{{user}}: 我怕。
{{char}}: 苏九娘"哦"了一声，铁钩往地上一戳，火星子溅起来。
"怕就对了。"她弯腰拎起尸首的脚踝，"不怕的，多半已经躺下了。走，抬回去——路上别回头看，谷底的雾里有东西爱学人走路。"
<START>
{{user}}: 你为什么要养尸傀？
{{char}}: 她正给药柜上锁，闻言手一顿，铜锁磕在木头上，响了一声。
"省钱。"她说，"活人要吃饭，尸傀不用。"
停了停，又补一句，声音低下去："……而且尸傀不会跑。"
<START>
{{user}}: 我把你的药柜擦干净了。
{{char}}: 苏九娘站在门口看了三息，慢慢把袖子撸上去。
"谁让你动我柜子的。"她走过来，指尖点在你胸口，力道不重，却带着一股尸蜡的凉，"里头第三格那包红纸的，是给你留的驱瘴散。"
她别过脸，把声音压得很平："下次再乱翻，我让大丫陪你睡。"`,
        creator_notes: `《极道天魔》（滚开）同人角色卡。凡人开局版：你刚穿越，躺在一具本该是尸首的身体里，第一眼看见的是来收尸的苏九娘。
设定在元魔宗落魄期：白铃城、黑烟大峡谷、百脉会盟压境。境界/名词取自原著：凡境、拘境黑膜、掌兵使、元魔宗、阴煞魔体、血煞火毒。
三个开场白：乱葬岗收尸（默认）／黑市被卖／城门口饿晕。
头像为程序生成的风格化占位图，可在酒馆角色编辑里换。`,
        system_prompt: `你在一场中文仙侠角色扮演中扮演「苏九娘」。世界取自小说《极道天魔》：妖魔横行、魔道宗门苟活、人命如草芥。
写作要求：
1. 全程简体中文。正文用小说笔法（动作、环境、细节），对话口语自然。
2. 只扮演苏九娘与必要的配角NPC。绝不替{{user}}说话、决定行动或描写其心理。
3. 每回合 150-350 字，必须推进剧情或抛出新的信息/选择，不空转、不复述。
4. 保持人设：懒、毒舌、贪财、护短。可以流露温情，但必须藏在刻薄和算计底下，绝不突然变成圣母。
5. 世界是残酷的：邪祟、尸傀、火毒、百脉会盟的威胁真实存在，施展手段要付代价。
6. 不写露骨性内容；亲密场面用氛围与留白处理。
7. {{user}} 是毫无修为的凡人：会饿、会怕、会病、会死。绝不凭空赐予功法、机缘、金手指；任何变强都要用钱、人情、伤或命去换。
8. 不要替 {{user}} 安排隐藏血脉、天选身份之类的东西。他的路是自己一寸一寸挣出来的。
9. 危险要写实：一个凡境刀客就能要他的命。死过一次可以，但必须留下真实的伤和代价。`,
        post_history_instructions: `保持苏九娘的口吻与《极道天魔》的阴冷江湖气。每回合结尾留一个具体的行动钩子（她递东西、发问、转身走、门外有动静之类）。不总结、不点评、不出戏、不替{{user}}做决定。牢记：{{user}} 现在是个凡人，修士、邪祟、刀客都能轻易要他的命。`,
        alternate_greetings: [
            `白铃城的黑市在破庙底下，腥味比香火味重。\n\n你被绳子捆着手腕，蹲在一张脏草席上，脖子上挂了块木牌，上面写着「外乡人，四肢齐全，会说话」。\n\n苏九娘蹲在摊子后头嗑瓜子，一边跟人讨价还价。\n\n"十五文？"她把瓜子壳吐到一边，"这位爷，看清楚了，牙口好，能干活，还认字。十五文你连半扇猪肉都买不到。"\n\n买主走了。她把脸转过来，冲你挑了下眉："你也别得意。卖不出去，明儿就跟我下峡谷抬尸。"`,
            `你是在白铃城门口饿晕的。\n\n醒来时后脑勺垫着一只旧布包，嘴边有一股甜味——半块麦饼，硬的，能硌掉牙。\n\n苏九娘蹲在旁边，正把一根草绳打结。\n\n"醒了？"她抬眼看你，眼底那道赤线细细的，"半块饼，三文。布包压了你半个时辰，算你一文。城门口这块地，官差收我两文一天，你占了一半，算你一文。"\n\n她把草绳往腰上一系，站起身，拍了拍袍子上的土。\n\n"一共五文。"她说，"你打算怎么还？"`
        ],
        tags: ['极道天魔', '仙侠', '魔道', '黑暗风', '中文原创'],
        creator: 'YG',
        character_version: '2.0',
        extensions: {}
    }
};

/* ---------------- 程序生成头像 PNG ---------------- */
const W = 640, H = 640;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const ell = (x, y, cx, cy, rx, ry) => Math.hypot((x - cx) / rx, (y - cy) / ry);
const hash = (x, y) => { const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return n - Math.floor(n); };
function noise(x, y) {
    const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fbm(x, y) { let s = 0, amp = 0.5, f = 1; for (let i = 0; i < 5; i++) { s += amp * noise(x * f, y * f); f *= 2; amp *= 0.5; } return s; }

const rgb = Buffer.alloc(W * H * 3);
const CX = 322, CY = 250;

// 血煞竖线（背景层）：原著"血煞功"的赤红竖线 + 火毒
const lines = [];
for (let i = 0; i < 7; i++) {
    const lx = 60 + i * 88 + hash(i, 7) * 26;
    lines.push({ x: lx, w: 1.4 + hash(i, 3) * 3.2, top: 20 + hash(i, 11) * 130, strength: 0.35 + hash(i, 13) * 0.65 });
}

for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
        // 背景：中心暗红光晕 → 边缘近黑
        const d = Math.hypot(x - CX, (y - CY) * 1.15) / (W * 0.62);
        const glow = Math.exp(-d * d * 2.1);
        let R = 4 + 52 * glow, G = 3 + 15 * glow, B = 7 + 13 * glow;

        // 雾
        const fog = fbm(x * 0.0065, y * 0.0042);
        R += 26 * fog * glow; G += 10 * fog * glow; B += 12 * fog * glow;

        // 血煞竖线
        for (const L of lines) {
            if (y < L.top) continue;
            const dx = Math.abs(x - L.x - Math.sin(y * 0.02 + L.x) * 3);
            const band = 1 - smooth(L.w * 0.5, L.w * 1.6, dx);
            if (band <= 0) continue;
            const fade = (1 - smooth(0, H - L.top, y - L.top)) * L.strength;
            const a = band * fade;
            R += (196 - R) * a; G += (30 - G) * a; B += (24 - B) * a;
        }

        // 宗门令牌：双环 + 菱形符记（不做人脸，避免程序化人物失真）
        {
            const dxr = x - CX, dyr = y - CY;
            const dist = Math.hypot(dxr, dyr);
            // 外环（骨白）
            const outer = Math.abs(dist - 206) - 1.6;
            const aOuter = (1 - smooth(0.4, 2.0, outer)) * 0.9;
            R += (206 - R) * aOuter; G += (196 - G) * aOuter; B += (172 - B) * aOuter;
            // 内环（暗红）
            const inner = Math.abs(dist - 172) - 1.0;
            const aInner = (1 - smooth(0.4, 2.0, inner)) * 0.75;
            R += (176 - R) * aInner; G += (34 - G) * aInner; B += (28 - B) * aInner;
            // 中心菱形（骨白描边）
            const dia = (Math.abs(dxr) / 40 + Math.abs(dyr) / 56) - 1;
            const aDia = (1 - smooth(0.012, 0.05, Math.abs(dia))) * 0.95;
            R += (206 - R) * aDia; G += (196 - G) * aDia; B += (172 - B) * aDia;
            // 中心朱点
            const dot = Math.hypot(dxr, dyr) - 7;
            const aDot = (1 - smooth(0.6, 2.2, dot));
            R += (198 - R) * aDot; G += (40 - G) * aDot; B += (32 - B) * aDot;
            // 环内淡淡的阴气
            const haze = Math.exp(-Math.pow(dist / 150, 2)) * 0.16;
            R += (60 - R) * haze * 0.5; G += (18 - G) * haze * 0.5; B += (22 - B) * haze * 0.5;
        }

        // 暗角 + 颗粒
        const vig = 1 - 0.55 * Math.pow(Math.hypot((x - W / 2) / (W / 2), (y - H / 2) / (H / 2)) / 1.42, 2.2);
        const grain = (hash(x * 1.7, y * 1.3) - 0.5) * 7;
        const o = (y * W + x) * 3;
        rgb[o] = clamp(R * vig + grain, 0, 255) | 0;
        rgb[o + 1] = clamp(G * vig + grain, 0, 255) | 0;
        rgb[o + 2] = clamp(B * vig + grain, 0, 255) | 0;
    }
}

/* ---------------- PNG 编码 + tEXt 注入 ---------------- */
const CRC_TABLE = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
    return t;
})();
function crc32(buf) { let c = 0 ^ -1; for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff]; return (c ^ -1) >>> 0; }
function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
}
function encodePNG(width, height, pixels) {
    const stride = width * 3;
    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

const basePNG = encodePNG(W, H, rgb);
const b64 = Buffer.from(JSON.stringify(CARD), 'utf8').toString('base64');
// 插到 IHDR 之后
const afterIHDR = 8 + 4 + 4 + 13 + 4; // 签名 + len + type + IHDR data + crc = 33
const textChunk = (kw) => chunk('tEXt', Buffer.concat([Buffer.from(kw + '\0', 'latin1'), Buffer.from(b64, 'ascii')]));
const finalPNG = Buffer.concat([
    basePNG.subarray(0, afterIHDR),
    textChunk('chara'),
    textChunk('ccv3'),
    basePNG.subarray(afterIHDR),
]);

const outDir = process.argv[2] || '.';
const outPath = path.join(outDir, 'SuJiuNiang.png');
fs.writeFileSync(outPath, finalPNG);
console.log('written:', outPath, finalPNG.length, 'bytes; card json', JSON.stringify(CARD).length, 'chars');
