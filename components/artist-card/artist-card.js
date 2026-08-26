// components/artist-card/artist-card.js
Component({
  properties: {
    artist: {
      type: Object,
      value: {}
    },
    layout: {
      type: String,
      value: 'horizontal' // horizontal | vertical
    }
  },
  methods: {
    onTap() {
      this.triggerEvent('tap', { id: this.data.artist.id });
    }
  }
});
