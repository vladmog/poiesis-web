self.onmessage = ({data: milliseconds}) => {
  setTimeout(() => self.postMessage(null), milliseconds);
};
