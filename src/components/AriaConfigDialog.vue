<script setup>
import { reactive, ref } from 'vue'
import Icon from './Icon.vue'
import { downloaders, downloaderName } from '../utils/storage.js'
const props = defineProps({ config: Object, service: Object })
const emit = defineEmits(['save', 'back'])
const form = reactive({
  ...props.config,
  restoreFirst: props.config.restoreFirst === true,
  autoEmptyTrash: props.config.autoEmptyTrash === true
})
const reveal = ref(false)
const notice = ref('')
const busy = ref(false)

async function apply(save) {
  busy.value = true
  notice.value = ''
  try {
    const config = props.service.validate(form)
    if (save) {
      await props.service.save(config)
      emit('save', config)
    } else {
      await props.service.check(config)
      notice.value = downloaderName(config.downloader) + ' 连接正常'
    }
  } catch (error) {
    notice.value = error.message
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <form class="pp-settings" @submit.prevent="apply(true)">
    <div class="pp-bar">
      <button type="button" class="pp-icon" aria-label="返回" @click="emit('back')"><Icon name="back"/></button>
      <h2 tabindex="-1">下载器设置</h2>
    </div>
    <div class="pp-scroll pp-fields">
      <label>下载器
        <select v-model="form.downloader" aria-label="选择下载器">
          <option v-for="(name, id) in downloaders" :key="id" :value="id">{{ name }}</option>
        </select>
      </label>
      <label>RPC 地址<input v-model.trim="form.host" type="url" required placeholder="http://127.0.0.1:6800/jsonrpc"></label>
      <div class="pp-key"><label for="pp-token">RPC 密钥</label>
        <span class="pp-secret"><input id="pp-token" v-model="form.token" :type="reveal ? 'text' : 'password'" autocomplete="off" placeholder="可留空">
          <button type="button" class="pp-link" @click="reveal = !reveal">{{ reveal ? '隐藏' : '显示' }}</button>
        </span>
      </div>
      <label>服务器下载目录<input v-model.trim="form.path" :placeholder="'留空则使用 ' + downloaderName(form.downloader) + ' 默认目录'"></label>
      <label>其他参数<input v-model.trim="form.params" placeholder="例如 split=5;max-connection-per-server=5"></label>
      <label class="pp-check"><input v-model="form.restoreFirst" type="checkbox">分享文件先转存再下载（仅在直链不稳定时开启）</label>
      <p class="pp-note">默认直链优先：先下载分享直链，只有下载器实际报 416 才转存临时副本并重试，不提前消耗转存额度。开启此项后，已登录时会直接转存再下载，每项消耗一次转存额度；未登录且直链可用时仍直连。下载完成后永久删除脚本创建的临时副本，不经过回收站。</p>
      <label class="pp-check"><input v-model="form.autoEmptyTrash" type="checkbox">下载完成后自动清空 PikPak 回收站（可选，默认关闭）</label>
      <p class="pp-note">仅在你勾选后生效：脚本在下载器中同步到尚未处理过的已完成 PikPak 任务（包括开启前就已存在的历史完成项）时，会清空整个回收站，包含你手动删除的文件，删除后无法恢复。脚本自己的临时副本不受此开关影响，始终只永久删除对应副本。</p>
      <p v-if="form.downloader === 'mdm'" class="pp-note">MDM 设置：选项 → 远程 → aria2 RPC，勾选“响应 aria2 RPC 调用”和“允许网页使用”。默认地址为 http://127.0.0.1:6800/jsonrpc；如设置了密钥，请填到上方。网页下载器无法回传 416 任务状态，因此自动修复与清理仅对这里配置的下载器生效。</p>
      <p v-if="config.legacy" class="pp-note">保存后配置将写入此脚本的独立存储。旧版页面配置不会自动删除。</p>
      <p role="status">{{ notice }}</p>
    </div>
    <div class="pp-foot">
      <button type="button" class="pp-secondary" :disabled="busy" @click="apply(false)">测试连接</button>
      <button class="pp-primary" :disabled="busy">保存设置</button>
    </div>
  </form>
</template>
