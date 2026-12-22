<script setup>
import { reactive, ref } from 'vue'
import Icon from './Icon.vue'
import { downloaders, downloaderName } from '../utils/storage.js'
const props = defineProps({ config: Object, service: Object })
const emit = defineEmits(['save', 'back'])
const form = reactive({ ...props.config })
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
      <p class="pp-note">直链优先：登录和匿名都先从分享页取直链，不预先转存。只有下载器实际报 HTTP 416 时才转存临时副本并重试，每次恢复最多尝试 3 次；下载失败时可在结果页手动点临时转存重试。</p>
      <p class="pp-note"><b>安全清理：</b>下载成功后仅永久删除本次转存生成的独占临时目录和文件，并校验归属；仅当回收站没有其他内容时才执行清空确认。回收站里有任何非本次临时项时会保护性跳过清空，不会误删你原有的文件。</p>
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
