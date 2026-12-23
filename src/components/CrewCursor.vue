<script setup lang="ts">
defineProps<{ color: string; ink: string; outline: string }>();
</script>

<template>
  <svg class="crew-cursor" viewBox="0 0 32 40" fill="none" aria-hidden="true">
    <path d="M4 3.5v27c0 1.5 1.7 2.3 2.8 1.3l6.5-6 4.3 9.4c.5 1.1 1.7 1.5 2.8 1l3.2-1.5c1.1-.5 1.5-1.7 1-2.8l-4.2-9.1h8.1c1.6 0 2.3-1.9 1.1-2.9L6.8 2.2C5.7 1.3 4 2 4 3.5Z"
      :fill="color" :stroke="outline" stroke-width="2.2" stroke-linejoin="round" />
    <g class="crew-eyes" :fill="ink"><circle cx="8.6" cy="17" r="1.55" /><circle cx="15" cy="17" r="1.55" /></g>
    <path d="M10 20.4c.9 1.3 2.7 1.3 3.6 0" :stroke="ink" stroke-width="1.4" stroke-linecap="round" />
  </svg>
</template>

<style scoped>
.crew-cursor { display: block; }
.crew-eyes { transform-box: fill-box; transform-origin: center; }
</style>
