'use strict';

const assets = require('../renderer/assets/logos/manifest.json');

const logos = {
  'capri-web': 'searxng', tor: 'torbrowser', ahmia: 'ahmia', comfyui: 'comfyui', context7: 'context7',
  docker: 'docker', freetube: 'freetube', freshrss: 'freshrss', gcalendar: 'googlecalendar', gcal: 'googlecalendar',
  gcontacts: 'google', gdocs: 'googledocs', gdrive: 'googledrive', gmail: 'gmail',
  gsheets: 'googlesheets', gslides: 'googleslides', 'google-workspace': 'googledrive',
  'gemini-notebook': 'notebooklm', github: 'github', 'health-connect': 'healthconnect', healthconnect: 'healthconnect',
  'home-server': 'linuxmint', huggingface: 'huggingface', libreoffice: 'libreoffice',
  'nomad-kiwix': 'kiwix', obsidian: 'obsidian', opennotebook: 'opennotebook',
  penpot: 'penpot', presenton: 'presenton', 'proton-pim': 'protonmail',
  'science-search': 'openalex', 'reputation-check': 'searxng', telegram: 'telegram', wger: 'wger', youtube: 'youtube',
  'phone-health': 'healthconnect', 'phone-shizuku': 'shizuku', 'phone-habits': 'loophabits',
  'phone-maps': 'organicmaps', 'phone-fossify': 'fossify', 'phone-wger': 'wger',
  'phone-fmd': 'findmydevice', 'phone-termux': 'termux', 'phone-twine': 'twine',
  fmd: 'findmydevice', 'find-my-device': 'findmydevice', findmydevice: 'findmydevice',
  'srv-penpot': 'penpot', 'srv-presenton': 'presenton', 'srv-opennotebook': 'opennotebook',
  'pc-tor': 'torbrowser', 'pc-nomad': 'kiwix', 'srv-postiz': 'postiz', 'srv-aperisolve': 'aperisolve',
  aperisolve: 'aperisolve',
  'srv-wger': 'wger', 'srv-fmd': 'findmydevice', 'srv-kuma': 'uptimekuma',
  'srv-freshrss': 'freshrss', 'srv-searxng': 'searxng', 'srv-homeassistant': 'homeassistant',
  'srv-amnezia': 'amnezia', 'srv-kolibri': 'kolibri', 'srv-meshtastic': 'meshtastic',
  'srv-nomad-pack': 'nomad', 'srv-nomad-admin': 'nomad',
  'capri-nomad-local': 'kiwix', 'capri-tor-netns': 'torbrowser', 'capri-tor-gw': 'torbrowser',
  'penpot-penpot-frontend-1': 'penpot', 'penpot-penpot-backend-1': 'penpot',
  'penpot-penpot-exporter-1': 'penpot', 'penpot-penpot-admin-console-1': 'penpot',
  'penpot-penpot-postgres-1': 'penpot', 'penpot-penpot-mcp-1': 'penpot',
  'penpot-penpot-mailpit-1': 'penpot', 'penpot-penpot-valkey-1': 'penpot',
  'opennotebook-open_notebook-1': 'opennotebook', 'opennotebook-surrealdb-1': 'opennotebook',
  'presenton-presenton-1': 'presenton',
  postiz: 'postiz', temporal: 'postiz', 'temporal-ui': 'postiz', 'temporal-admin-tools': 'postiz',
  'temporal-postgresql': 'postiz', 'temporal-elasticsearch': 'postiz', 'postiz-postgres': 'postiz', 'postiz-redis': 'postiz',
  'aperisolve-web': 'aperisolve', 'aperisolve-mcp': 'aperisolve', 'aperisolve-worker-1': 'aperisolve',
  'aperisolve-cron': 'aperisolve', 'rq-dashboard': 'aperisolve',
  'searxng-searxng-1': 'searxng', 'capri-stack-fmd-server-1': 'findmydevice',
  'capri-stack-uptime-kuma-1': 'uptimekuma', 'capri-stack-freshrss-1': 'freshrss',
  'capri-stack-homeassistant-1': 'homeassistant', 'hub-awg-1': 'amnezia',
  'capri-wger': 'wger', 'capri-wger-nginx': 'wger', 'capri-wger-db': 'wger', 'capri-wger-powersync': 'powersync',
  nomad_admin: 'nomad', nomad_mysql: 'nomad', nomad_redis: 'nomad', nomad_disk_collector: 'nomad', nomad_updater: 'nomad',
  nomad_kolibri_2: 'kolibri', nomad_meshtastic_web: 'meshtastic',
  nomad_kiwix_server: 'kiwix', nomad_stirling_pdf: 'stirlingpdf', nomad_calibreweb: 'calibreweb',
  nomad_homebox: 'homebox', nomad_translate: 'libretranslate', nomad_filebrowser: 'filebrowser',
  nomad_cyberchef: 'cyberchef', nomad_it_tools: 'ittools', nomad_qdrant: 'qdrant', nomad_dozzle: 'dozzle',
  'tool-data': 'pandas', 'tool-media': 'ffmpeg', 'tool-docs': 'libreoffice', 'tool-kensaku': 'kensaku',
  'tool-upscayl': 'upscayl', 'tool-penpot-mcp': 'penpot', 'tool-blender-mcp': 'blender',
  'tool-comfy': 'comfyui', 'tool-agent-desktop': 'agentdesktop', 'tool-whisper': 'openai',
  'tool-yt-dlp': 'ytdlp', 'yt-dlp': 'ytdlp', ytdlp: 'ytdlp',
  'agent-desktop': 'agentdesktop', agentdesktop: 'agentdesktop',
  'tool-proton-sync': 'protonmail', 'bridge-freshrss': 'freshrss', 'bridge-fmd': 'findmydevice',
  'bridge-homebox': 'homebox', 'bridge-calibre': 'calibreweb',
  camoufox: 'camoufox', ffmpeg: 'ffmpeg', whisper: 'openai', pubmed: 'pubmed',
};

function activityLogo(name, { tool, args = {} } = {}) {
  const logo = (id) => Object.hasOwn(logos, id) ? logos[id] : undefined;
  let id;
  switch (tool) {
    case 'terminal_run': id = 'powershell'; break;
    case 'lora_train':
    case 'lora_looks': id = 'onetrainer'; break;
    case 'docker_control': id = logo(args.container) || logo(args.stackId) || 'docker'; break;
    case 'phone_action': id = logo(args.moduleId) || 'android'; break;
    case 'web_open':
    case 'web_read': id = name === 'tor' ? 'torbrowser' : 'camoufox'; break;
    case 'pc_tool_run':
      id = args.action === 'probe' ? logo(args.toolId) : {
        analyze: 'pandas', convert: args.format === 'png' ? 'inkscape' : 'libreoffice',
        transcribe: 'openai', upscale: 'upscayl', kensaku: 'kensaku',
      }[args.action];
      break;
    default: id = logo(name);
  }
  return id && Object.hasOwn(assets, id) ? id : undefined;
}

module.exports = { activityLogo };
