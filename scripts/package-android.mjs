// Android Release APK 打包归档脚本。
// 校验 Flutter 构建生成的 `app-release.apk` 存在性及 ZIP/CRC 结构完整性后，
// 创建全新发布目录并以独占拷贝方式产出带版本号的归档文件。

import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const usage = 'Usage: node scripts/package-android.mjs --version VERSION --out NEW_RELEASE_DIR';
const source = fileURLToPath(new URL('../build/app/outputs/flutter-apk/app-release.apk', import.meta.url));

// 借助 Python 标准库 zipfile 校验 APK 必备成员（AndroidManifest.xml、classes.dex）非空及全包 CRC 完好；
// APK 签名合法性由发布工作流中的 apksigner 独立验证。
// Python's ZIP reader verifies the directory, member headers, and CRCs for both stored and
// compressed entries. Signing is verified independently by apksigner in the workflow.
const checkApk = `
import sys
import zipfile

try:
    with zipfile.ZipFile(sys.argv[1]) as apk:
        for name in ('AndroidManifest.xml', 'classes.dex'):
            if apk.getinfo(name).file_size == 0:
                raise ValueError('empty ' + name)
        damaged = apk.testzip()
        if damaged is not None:
            raise ValueError('damaged ZIP member: ' + damaged)
except (KeyError, OSError, ValueError, zipfile.BadZipFile) as error:
    sys.exit('Invalid APK: ' + str(error))
`;

try {
  // 解析并严格校验版本号字符集，防止路径穿越或非法文件名。
  const { values } = parseArgs({ options: { version: { type: 'string' }, out: { type: 'string' } } });
  const { version, out } = values;
  if (!version || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(version) || !out) throw Error(usage);

  // 使用 lstat 确认源 APK 为非空普通文件，并区分“尚未构建”与其他文件系统错误。
  const apk = await lstat(source).catch(error => {
    if (error.code === 'ENOENT') throw Error('Build the Android release APK before packaging.');
    throw error;
  });
  if (!apk.isFile() || !apk.size) throw Error('The Android release APK must be a nonempty file.');

  // 执行内联 Python 脚本做 ZIP 完整性自检，确保未损坏后再归档。
  const result = spawnSync('python', ['-c', checkApk, source], { stdio: 'inherit' });
  if (result.error?.code === 'ENOENT') throw Error('Python 3 is required on PATH to validate the APK.');
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error('The APK failed ZIP validation.');

  // 不允许复用已存在的发布目录且以 COPYFILE_EXCL 独占写入，防止意外覆盖历史版本产物。
  const destination = resolve(out);
  await mkdir(destination);
  const packagePath = resolve(destination, `NekoTribe-${version}-android.apk`);
  await copyFile(source, packagePath, constants.COPYFILE_EXCL);
  console.info(packagePath);
} catch (error) {
  console.error(error.code === 'EEXIST' ? 'Release directory already exists.' : error.message);
  process.exitCode = 1;
}
