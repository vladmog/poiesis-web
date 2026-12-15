// One request at a time. Keep partial lines between USB packets.
export class EbbPort {
  static async connect(serial) {
    const port=await serial.requestPort({filters:[{usbVendorId:0x04d8,usbProductId:0xfd92}]});
    await port.open({baudRate:9600});
    const device=new EbbPort(port);
    try {
      const version=await device.command('V', /^EBB.*(?:Firmware|Version)/i);
      device.version=version;
      return device;
    } catch(error) {
      await device.close();
      throw error;
    }
  }
  constructor(port) {
    this.port=port;
    this.reader=port.readable.getReader();
    this.writer=port.writable.getWriter();
    this.reading=this.read();
  }
  async read() {
    let tail='';
    const decoder=new TextDecoder();
    try {
      while(true) {
        const {done,value}=await this.reader.read();
        if(done) break;
        const lines=(tail+decoder.decode(value,{stream:true})).split(/[\r\n]+/);
        tail=lines.pop();
        for(const line of lines) {
          if(line.startsWith('!')) this.pending?.reject(Error(line));
          else if(this.pending?.match.test(line)) {
            if(this.pending.trailingAck) {
              this.pending.data=line;
              this.pending.match=/^OK$/i;
              this.pending.trailingAck=false;
            } else this.pending.resolve(this.pending.data ?? line);
          }
        }
      }
    } catch(error) { this.failure=error; }
    this.failure ||= Error('USB connection closed.');
    this.pending?.reject(this.failure);
    this.reader.releaseLock();
    this.onclose?.();
  }
  async buttonPressed() {
    return (await this.command('QB', /^[01]$/, true))==='1';
  }
  async command(command,match=/^OK$/i,trailingAck=false) {
    if(this.failure) throw this.failure;
    if(this.pending) throw Error('Another serial command is pending.');
    let timer;
    try {
      return await new Promise((resolve,reject)=>{
        this.pending={match,resolve,reject,trailingAck};
        timer=setTimeout(()=>reject(Error('Plotter did not acknowledge '+command.split(',')[0]+'.')),2200);
        this.writer.write(new TextEncoder().encode(command+'\r')).catch(reject);
      });
    } finally { clearTimeout(timer); this.pending=null; }
  }
  async close() {
    if(this.closing) return this.closing;
    this.closing=(async()=>{
      await this.reader.cancel().catch(()=>{});
      await this.reading;
      this.writer.releaseLock();
      await this.port.close();
    })();
    return this.closing;
  }
}
