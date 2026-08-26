// components/service-card/service-card.js
Component({
  properties: {
    service: {
      type: Object,
      value: {}
    }
  },
  methods: {
    onTap() {
      const id = this.data.service.id;
      this.triggerEvent('tap', { id });
      wx.navigateTo({ url: `/pages/detail/detail?serviceId=${id}` });
    }
  }
});
