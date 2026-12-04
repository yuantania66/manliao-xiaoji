const moods = [
  { name: "晴朗", desc: "轻松", icon: "sunny" },
  { name: "晴转多云", desc: "有点累", icon: "partly-cloudy" },
  { name: "多云", desc: "平静", icon: "cloudy" },
  { name: "阴天", desc: "压抑", icon: "overcast" },
  { name: "小雨", desc: "委屈", icon: "rain" },
  { name: "暴雨", desc: "崩溃", icon: "storm" },
  { name: "雾", desc: "迷茫", icon: "fog" },
  { name: "彩虹", desc: "释然", icon: "rainbow" },
  { name: "月夜", desc: "孤独", icon: "moon" }
];

const webMoodIcons = { sun: "sunny", sunCloud: "partly-cloudy", partly: "cloudy", cloud: "overcast" };

const getSavedNoteMood = (name, icon) => {
  const mood = moods.find((item) => item.name === name) ||
    moods.find((item) => item.icon === (webMoodIcons[icon] || icon));
  if (mood) return mood;
  return name ? { name, desc: "" } : null;
};

module.exports = { moods, getSavedNoteMood };
